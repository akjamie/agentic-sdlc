import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { sddChangeDir } from '../lib/paths.js';
import { git } from '../lib/git.js';
import { withWindowsRetry } from './locks.js';

export const LEDGER_FILE = 'runner-events.jsonl';
export const DAG_STATE_FILE = 'dag-state.json';
export const GENESIS_HASH = 'sha256:GENESIS';

export const EVENT_TYPES = new Set([
  'run.started',
  'plan.snapshot',
  'plan.evolved', // M2-M4 placeholder: controlled plan evolution
  'task.started',
  'task.interrupted',
  'task.requeued',
  'red.recorded',
  'green.recorded',
  'merged',
  'blocked',
  'spec_gap',
  'skipped', // M2-M4 placeholder: conditional task skip
  'review.recorded',
  'phase.recorded',
  'run.paused',
  'run.finished',
]);

export const SUPPORTED_LEDGER_VERSION = 1;

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out = {};
  for (const k of Object.keys(value).sort()) {
    if (value[k] !== undefined) {
      out[k] = canonicalize(value[k]);
    }
  }
  return out;
}

export function computeEventHash(recordWithoutHash) {
  const canonical = JSON.stringify(canonicalize(recordWithoutHash));
  const digest = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
  return `sha256:${digest}`;
}

export function ledgerPath(repoRoot, slug) {
  return path.join(sddChangeDir(repoRoot, slug), LEDGER_FILE);
}

export function dagStatePath(repoRoot, slug) {
  return path.join(sddChangeDir(repoRoot, slug), DAG_STATE_FILE);
}

export function writeDagStateSnapshot(repoRoot, slug, state) {
  const p = dagStatePath(repoRoot, slug);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  withWindowsRetry(() => {
    fs.writeFileSync(p, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  });
  return p;
}

/**
 * Load and verify hash-chained runner-events.jsonl (fail-closed).
 */
export function loadLedger(repoRoot, slug) {
  const p = ledgerPath(repoRoot, slug);
  if (!fs.existsSync(p)) return [];

  const raw = withWindowsRetry(() => fs.readFileSync(p, 'utf8'));
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const events = [];

  for (let i = 0; i < lines.length; i += 1) {
    let ev;
    try {
      ev = JSON.parse(lines[i]);
    } catch {
      const err = new Error(`Corrupted JSON in ${LEDGER_FILE} at line ${i + 1} for '${slug}'`);
      err.code = 'LEDGER_TAMPERED';
      throw err;
    }

    const expectedSeq = i + 1;
    if (ev.seq !== expectedSeq) {
      const err = new Error(`Ledger sequence mismatch at line ${i + 1}: expected seq=${expectedSeq}, got ${ev.seq}`);
      err.code = 'LEDGER_TAMPERED';
      throw err;
    }

    const expectedPrev = i === 0 ? GENESIS_HASH : events[i - 1].hash;
    if (ev.prevHash !== expectedPrev) {
      const err = new Error(`Ledger prevHash mismatch at seq=${ev.seq}`);
      err.code = 'LEDGER_TAMPERED';
      throw err;
    }

    const { hash, ...body } = ev;
    const expectedHash = computeEventHash(body);
    if (hash !== expectedHash) {
      const err = new Error(`Ledger hash mismatch at seq=${ev.seq}`);
      err.code = 'LEDGER_TAMPERED';
      throw err;
    }
    validateLedgerEventShape(ev, i + 1);

    events.push(ev);
  }

  return events;
}

function validateLedgerEventShape(ev, lineNo) {
  const bad = (msg) => {
    const err = new Error(`Invalid ledger event at seq=${ev?.seq ?? lineNo}: ${msg}`);
    err.code = 'LEDGER_SCHEMA_INVALID';
    throw err;
  };
  if (!ev || typeof ev !== 'object') bad('event must be an object');
  const version = ev.v ?? 1;
  if (!Number.isInteger(version) || version < 1 || version > SUPPORTED_LEDGER_VERSION) {
    bad(`unsupported event schema version '${ev.v}'`);
  }
  if (typeof ev.type !== 'string' || !EVENT_TYPES.has(ev.type)) bad(`unknown event type '${ev.type}'`);
  if (typeof ev.ts !== 'string' || Number.isNaN(Date.parse(ev.ts))) bad('ts must be an ISO timestamp');
  if (!ev.payload || typeof ev.payload !== 'object' || Array.isArray(ev.payload)) bad('payload must be an object');
  if (ev.runId !== null && ev.runId !== undefined && typeof ev.runId !== 'string') bad('runId must be string or null');
  if (ev.type === 'review.recorded') {
    if (typeof ev.payload.headSha !== 'string' || !ev.payload.headSha) bad('review.recorded requires payload.headSha');
    if (!['APPROVE', 'REQUEST_CHANGES'].includes(String(ev.payload.verdict || '').toUpperCase())) {
      bad('review.recorded requires payload.verdict APPROVE|REQUEST_CHANGES');
    }
  }
}

/**
 * Atomically append a versioned, hash-chained event to runner-events.jsonl.
 */
export function appendEvent(repoRoot, slug, { runId, type, taskId = null, payload = {} }) {
  if (!EVENT_TYPES.has(type)) {
    throw new Error(`Unknown ledger event type '${type}'`);
  }

  const p = ledgerPath(repoRoot, slug);
  fs.mkdirSync(path.dirname(p), { recursive: true });

  const candidate = {
    v: SUPPORTED_LEDGER_VERSION,
    seq: 0,
    ts: new Date().toISOString(),
    runId: runId || null,
    type,
    taskId: taskId || null,
    payload: payload || {},
  };
  validateLedgerEventShape(candidate, 1);

  const existing = loadLedger(repoRoot, slug);
  const seq = existing.length + 1;
  const prevHash = existing.length === 0 ? GENESIS_HASH : existing[existing.length - 1].hash;

  const body = {
    v: 1,
    seq,
    ts: new Date().toISOString(),
    runId: runId || null,
    type,
    taskId: taskId || null,
    payload: payload || {},
    prevHash,
  };
  const record = {
    ...body,
    hash: computeEventHash(body),
  };

  withWindowsRetry(() => {
    fs.appendFileSync(p, `${JSON.stringify(record)}\n`, 'utf8');
  });

  return record;
}

/**
 * Pure state derivation from event ledger + tasksDoc.
 * READY is never persisted; it is computed dynamically by `computeReadySet`.
 */
export function deriveState(events = [], tasksDoc = null) {
  const tasks = {};
  for (const t of tasksDoc?.tasks || []) {
    tasks[t.id] = {
      id: t.id,
      title: t.title,
      dependsOn: [...(t.dependsOn || [])],
      ac: [...(t.ac || [])],
      scope: [...(t.scope || [])],
      status: 'pending',
      iterations: 0,
      workerId: null,
      worktreePath: null,
      taskBranch: null,
      redCommit: null,
      greenCommit: null,
      mergeCommit: null,
      reportDigest: null,
      testCmdHash: null,
      testFileTreeHash: null,
      reason: null,
    };
  }

  const state = {
    run: {
      runId: null,
      status: 'idle',
      concurrency: 1,
      mode: 'guided',
      integrationBranch: null,
      startedAt: null,
      finishedAt: null,
    },
    planHash: null,
    phase: 'planned',
    review: null,
    tasks,
    eventCount: events.length,
  };

  for (const ev of events) {
    const p = ev.payload || {};
    const t = ev.taskId ? tasks[ev.taskId] : null;
    if (ev.type === 'phase.recorded' && p.phase) state.phase = p.phase;

    switch (ev.type) {
      case 'run.started':
        state.run.runId = ev.runId;
        state.run.status = 'running';
        state.run.concurrency = p.concurrency ?? state.run.concurrency;
        state.run.mode = p.mode ?? state.run.mode;
        state.run.integrationBranch = p.integrationBranch ?? state.run.integrationBranch;
        state.run.startedAt = ev.ts;
        state.run.finishedAt = null;
        break;
      case 'plan.snapshot':
        state.planHash = p.planHash || null;
        break;
      case 'task.started':
        if (t) {
          t.status = 'running';
          t.iterations += 1;
          t.workerId = p.workerId ?? t.workerId;
          t.worktreePath = p.worktreePath ?? t.worktreePath;
          t.taskBranch = p.taskBranch ?? t.taskBranch;
          t.reason = null;
        }
        break;
      case 'task.interrupted':
        if (t) {
          t.status = 'interrupted';
          t.reason = p.reason || 'aborted';
        }
        break;
      case 'task.requeued':
        if (t) {
          t.status = 'pending';
          t.workerId = null;
          t.worktreePath = null;
          t.taskBranch = null;
          t.reason = p.reason || 'requeued';
        }
        break;
      case 'red.recorded':
        if (t) {
          t.redCommit = p.commitSha ?? t.redCommit;
          t.reportDigest = p.reportDigest ?? t.reportDigest;
          t.testCmdHash = p.testCmdHash ?? t.testCmdHash;
          t.testFileTreeHash = p.testFileTreeHash ?? t.testFileTreeHash;
        }
        break;
      case 'green.recorded':
        if (t) {
          t.greenCommit = p.commitSha ?? t.greenCommit;
          t.reportDigest = p.reportDigest ?? t.reportDigest;
          t.testCmdHash = p.testCmdHash ?? t.testCmdHash;
          t.testFileTreeHash = p.testFileTreeHash ?? t.testFileTreeHash;
        }
        break;
      case 'merged':
        if (t) {
          t.status = 'done';
          t.mergeCommit = p.mergeCommit ?? t.mergeCommit;
          t.reason = null;
        }
        break;
      case 'blocked':
        if (t) {
          t.status = 'blocked';
          t.reason = p.reason || 'blocked';
        }
        break;
      case 'spec_gap':
        if (t) {
          t.status = 'spec_gap';
          t.reason = p.reason || 'spec_gap';
        }
        break;
      case 'skipped':
        if (t) {
          t.status = 'skipped';
          t.reason = p.reason || 'skipped';
        }
        break;
      case 'review.recorded':
        state.review = {
          headSha: p.headSha || null,
          specSha: p.specSha || null,
          planHash: p.planHash || null,
          diffDigest: p.diffDigest || null,
          harness: p.harness || null,
          model: p.model || null,
          sessionId: p.sessionId || null,
          verdict: p.verdict || null,
        };
        if (state.review.verdict === 'APPROVE') state.phase = 'reviewed';
        break;
      case 'run.paused':
        state.run.status = 'paused';
        state.run.finishedAt = ev.ts;
        break;
      case 'run.finished':
        state.run.status = p.status || 'finished';
        state.run.finishedAt = ev.ts;
        if (p.status === 'completed' && state.phase === 'planned') state.phase = 'tasks_completed';
        break;
      case 'phase.recorded':
        if (p.phase) state.phase = p.phase;
        break;
      default:
        break;
    }
  }

  return state;
}

function commitExistsInGit(repoRoot, sha) {
  if (!sha) return false;
  const out = git(['cat-file', '-e', `${sha}^{commit}`], repoRoot, { allowFail: true });
  return out !== null;
}

/**
 * Reconcile derived ledger state against actual Git commits on recovery.
 * Any task marked `done` whose mergeCommit (or greenCommit) does not exist in Git
 * is downgraded back to `pending` so recovery re-executes it.
 */
export function reconcileWithGit(state, repoRoot) {
  const downgraded = [];
  for (const t of Object.values(state.tasks || {})) {
    if (t.status === 'running') {
      // Crashed mid-run: reset running task to pending for recovery
      t.status = 'pending';
      t.reason = 'recovered_from_interrupted_run';
      downgraded.push(t.id);
      continue;
    }
    if (t.status === 'done') {
      const anchor = t.mergeCommit || t.greenCommit;
      if (!anchor || !commitExistsInGit(repoRoot, anchor)) {
        t.status = 'pending';
        t.mergeCommit = null;
        t.reason = 'missing_git_commit';
        downgraded.push(t.id);
      }
    }
  }
  return { state, downgraded };
}

/**
 * Compute currently ready task IDs (pending + all dependsOn are done).
 * Also detects tasks blocked by upstream blocked/spec_gap dependencies.
 */
export function computeReadySet(state, tasksDoc) {
  const ready = [];
  const downstreamBlocked = [];
  const tasks = state?.tasks || {};

  for (const t of tasksDoc?.tasks || []) {
    const st = tasks[t.id];
    if (!st || st.status !== 'pending') continue;

    const deps = t.dependsOn || [];
    const hasBlockedDep = deps.some((d) => {
      const ds = tasks[d]?.status;
      return ds === 'blocked' || ds === 'spec_gap';
    });
    if (hasBlockedDep) {
      downstreamBlocked.push(t.id);
      continue;
    }

    const allDone = deps.every((d) => tasks[d]?.status === 'done');
    if (allDone) {
      ready.push(t.id);
    }
  }

  return { ready, downstreamBlocked };
}
