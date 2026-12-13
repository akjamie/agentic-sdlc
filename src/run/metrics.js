import fs from 'node:fs';
import path from 'node:path';
import { sddDir } from '../lib/paths.js';
import { listDir } from '../lib/fs.js';
import { loadLedger, deriveState } from './ledger.js';

/**
 * M4 runner metrics (SDD §8): aggregates local `.sdd/changes/*` DAG ledgers into
 * run-level throughput/recovery metrics:
 * - max observed concurrency (per run.finished payload + task-start overlap)
 * - overlap ratio vs serial baseline (1 - union(intervals) / sum(intervals) per parallel run)
 * - resume success rate (unique interrupted tasks that later reached done / unique interrupted)
 * - review-fix rounds (max plan.evolved review_fix_round round across changes)
 * - BLOCKED reasons tally
 * Events are filtered to the last `days` window (all events when days <= 0).
 * Pure local computation; never contacts the network or a live KB.
 */
export function computeRunnerMetrics(repoRoot, { days = 30 } = {}) {
  const changesDir = path.join(sddDir(repoRoot), 'changes');
  const empty = {
    days,
    changesScanned: 0,
    runs: { total: 0, completed: 0, paused: 0, blocked: 0 },
    maxObservedConcurrency: 0,
    overlapRatioVsSerialPct: null,
    resume: { interruptedTasks: 0, recoveredTasks: 0, successRatePct: null },
    reviewFixRounds: 0,
    blockedReasons: {},
  };
  if (!fs.existsSync(changesDir)) return empty;

  const cutoffMs = Number.isFinite(Number(days)) && Number(days) > 0
    ? Date.now() - (Number(days) * 24 * 60 * 60 * 1000)
    : null;
  let maxObservedConcurrency = 0;
  const overlapRatios = [];
  const interruptedByTask = new Map();
  const mergedTaskIds = new Set();
  let reviewFixRounds = 0;
  const blockedReasons = new Map();
  let totalRuns = 0;
  let completedRuns = 0;
  let pausedRuns = 0;
  let blockedRuns = 0;
  let changesScanned = 0;

  const dirs = listDir(changesDir).filter((e) => e.isDirectory());
  for (const ent of dirs) {
    const slug = ent.name;
    let events = [];
    try {
      events = loadLedger(repoRoot, slug);
    } catch {
      continue; // tampered/missing ledger: skip, don't fail metrics
    }
    if (cutoffMs !== null) {
      events = events.filter((ev) => {
        const ts = new Date(ev.ts).getTime();
        return Number.isFinite(ts) ? ts >= cutoffMs : true;
      });
    }
    if (events.length === 0) continue;
    changesScanned += 1;

    const byRun = new Map();
    for (const ev of events) {
      const runId = ev.runId || 'unknown';
      if (!byRun.has(runId)) byRun.set(runId, { started: [], terminals: new Map(), finished: null, concurrency: 1, pausedReason: null });
      const run = byRun.get(runId);
      switch (ev.type) {
        case 'run.started':
          totalRuns += 1;
          run.concurrency = ev.payload?.concurrency ?? 1;
          break;
        case 'task.started':
          run.started.push({ taskId: ev.taskId, ts: new Date(ev.ts).getTime() });
          break;
        case 'merged':
          run.terminals.set(ev.taskId, new Date(ev.ts).getTime());
          mergedTaskIds.add(`${slug}:${ev.taskId}`);
          break;
        case 'task.interrupted':
          run.terminals.set(ev.taskId, new Date(ev.ts).getTime());
          {
            const key = `${slug}:${ev.taskId}`;
            interruptedByTask.set(key, (interruptedByTask.get(key) || 0) + 1);
          }
          break;
        case 'blocked':
          run.terminals.set(ev.taskId, new Date(ev.ts).getTime());
          {
            const reason = ev.payload?.reason || 'unknown';
            blockedReasons.set(reason, (blockedReasons.get(reason) || 0) + 1);
          }
          break;
        case 'plan.evolved':
          if (ev.payload?.reason === 'review_fix_round') {
            reviewFixRounds = Math.max(reviewFixRounds, Number(ev.payload?.round) || 1);
          }
          break;
        case 'run.finished':
          run.finished = ev;
          if (ev.payload?.status === 'completed') completedRuns += 1;
          else if (ev.payload?.status === 'blocked') blockedRuns += 1;
          if (ev.payload?.maxObservedConcurrency) {
            maxObservedConcurrency = Math.max(maxObservedConcurrency, ev.payload.maxObservedConcurrency);
          }
          break;
        case 'run.paused':
          run.pausedReason = ev.payload?.reason || 'checkpoint';
          // Any pause except a lost lease is a real guided/aborted/halt pause.
          if (ev.payload?.reason !== 'lease_lost') pausedRuns += 1;
          break;
        default:
          break;
      }
    }

    // Per-run overlap ratio vs serial baseline: 1 - (union of task intervals / sum of
    // task intervals). 0% means fully serial, higher means more parallel work overlapped.
    for (const run of byRun.values()) {
      if (run.started.length < 2) continue;
      const intervals = [];
      let serialSum = 0;
      for (const s of run.started) {
        const end = run.terminals.get(s.taskId) ?? s.ts;
        const len = Math.max(0, end - s.ts);
        if (len > 0) {
          intervals.push([s.ts, end]);
          serialSum += len;
        }
      }
      if (serialSum <= 0 || intervals.length < 2) continue;
      intervals.sort((a, b) => a[0] - b[0]);
      let union = 0;
      let [curStart, curEnd] = intervals[0];
      for (let i = 1; i < intervals.length; i += 1) {
        const [s, e] = intervals[i];
        if (s <= curEnd) {
          curEnd = Math.max(curEnd, e);
        } else {
          union += curEnd - curStart;
          curStart = s;
          curEnd = e;
        }
      }
      union += curEnd - curStart;
      const ratio = Math.max(0, Math.min(1, 1 - (union / serialSum)));
      overlapRatios.push(ratio);
    }
  }

  // Resume success: interrupted tasks that later reached done. Count unique tasks (not
  // raw interruption events) so a task interrupted twice still counts once.
  const interruptedUnique = interruptedByTask.size;
  let recoveredTasks = 0;
  for (const key of mergedTaskIds) {
    if (interruptedByTask.has(key)) recoveredTasks += 1;
  }
  const resumeRate = interruptedUnique > 0 ? Math.round((recoveredTasks / interruptedUnique) * 100) : null;
  const meanOverlap = overlapRatios.length > 0 ? Math.round((overlapRatios.reduce((a, b) => a + b, 0) / overlapRatios.length) * 100) : null;
  const blockedSorted = [...blockedReasons.entries()].sort((a, b) => b[1] - a[1]);

  return {
    days,
    changesScanned,
    runs: { total: totalRuns, completed: completedRuns, paused: pausedRuns, blocked: blockedRuns },
    maxObservedConcurrency,
    overlapRatioVsSerialPct: meanOverlap,
    resume: {
      interruptedTasks: interruptedUnique,
      recoveredTasks,
      successRatePct: resumeRate,
    },
    reviewFixRounds,
    blockedReasons: Object.fromEntries(blockedSorted),
  };
}

export function renderRunnerMetricsDashboard(runner) {
  const lines = [];
  lines.push('Runner DAG Metrics (local .sdd/ ledgers)');
  lines.push(`  • Changes with DAG runs           : ${runner.changesScanned}`);
  lines.push(`  • Runs total / completed / paused : ${runner.runs.total} / ${runner.runs.completed} / ${runner.runs.paused}`);
  lines.push(`  • Max observed concurrency        : ${runner.maxObservedConcurrency}`);
  lines.push(`  • Overlap ratio vs serial baseline: ${runner.overlapRatioVsSerialPct === null ? 'N/A (no parallel runs)' : `${runner.overlapRatioVsSerialPct}%`}`);
  lines.push(`  • Resume success rate             : ${runner.resume.successRatePct === null ? 'N/A (no interruptions)' : `${runner.resume.successRatePct}% (${runner.resume.recoveredTasks}/${runner.resume.interruptedTasks})`}`);
  lines.push(`  • Review fix rounds (max)         : ${runner.reviewFixRounds}`);
  const blocked = Object.entries(runner.blockedReasons || {});
  if (blocked.length > 0) {
    lines.push('  • BLOCKED reasons:');
    for (const [reason, count] of blocked.slice(0, 6)) {
      lines.push(`      - ${reason}: ${count}`);
    }
  } else {
    lines.push('  • BLOCKED reasons: (none)');
  }
  return lines.join('\n');
}
