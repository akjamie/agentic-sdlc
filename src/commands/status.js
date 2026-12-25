import path from 'node:path';
import { exists, readText, writeText, walkFiles, listDir } from '../lib/fs.js';
import { changeDir, openspecDir, CHANGES_DIR, resolveTasksYamlPath } from '../lib/paths.js';
import { requireRepo, toChangeSlug, jsonOut } from '../lib/cliutil.js';
import { lastCommitTouching, resolveDefaultBranch, currentBranch } from '../lib/git.js';
import { verdictOf } from './lint.js';
import { findMergedUnarchivedChanges, findReviewReadyChanges, formatReviewReadyReminders } from './archive.js';
import { countUncheckedTasks } from './verify.js';
import { parseTaskItems } from '../lib/tdd.js';
import { log } from '../lib/log.js';
import { renderDagStatusLines } from '../lib/tui.js';
import { resolveTopology } from '../lib/level.js';
import { computeTeamMetrics, renderMetricsDashboard, renderMetricsReportMarkdown } from '../lib/telemetry.js';
import { changeLockedPaths } from '../lib/policy.js';
import { parseTasksYaml } from '../run/tasks-schema.js';
import { loadLedger, deriveState, computeReadySet } from '../run/ledger.js';
import { computePlanDrift } from '../run/plan-evolution.js';
import { computeRunnerMetrics, renderRunnerMetricsDashboard } from '../run/metrics.js';

// Extract recorded PR metadata so status always prints the exact review-fix
// command (recognition over recall) without requiring a remote fetch.
function readPrHint(metaText) {
  const pick = (key) => {
    const m = metaText.match(new RegExp(`^\\s*${key}:\\s*['"]?([^\\s'"]*)['"]?\\s*$`, 'm'));
    return m && m[1] ? m[1] : null;
  };
  const url = pick('prUrl');
  const numRaw = pick('prNumber');
  const urlMatch = String(url || '').match(/\/(?:pull|merge_requests)\/(\d+)(?:$|[/?#])/i);
  const number = numRaw && /^\d+$/.test(numRaw) ? Number(numRaw) : (urlMatch ? Number(urlMatch[1]) : null);
  const type = (pick('lastPrType') || '').toLowerCase() || null;
  if (!url && !number) return null;
  return {
    url,
    number,
    type,
    fixCommand: number ? `asdlc fix ${number}` : null,
  };
}

// "Where am I?" for a change - a read-only view of the 7 stages from the working
// tree + git. Useful for humans and for an agent deciding the next command.
export function statusChange(changeId, opts = {}) {
  const repoRoot = requireRepo(opts);
  const slug = toChangeSlug(changeId);
  const branch = opts.protectedBranch ?? resolveDefaultBranch(repoRoot);
  const cdir = changeDir(repoRoot, slug);

  if (!exists(cdir)) {
    if (opts.json) {
      jsonOut({
        change: slug,
        exists: false,
        next: `asdlc new ${changeId}`
      });
      return 0;
    }
    log.plain(`change: ${slug}`);
    log.plain('  (not created)');
    log.plain(`next: asdlc new ${changeId}`);
    return 0;
  }

  const has = (f) => exists(path.join(cdir, f));
  const specFiles = exists(path.join(cdir, 'specs'))
    ? walkFiles(path.join(cdir, 'specs')).filter((f) => f.endsWith('spec.md')) : [];
  const review = has('review.md') ? readText(path.join(cdir, 'review.md')) : null;
  const verdict = review ? verdictOf(review) : null;
  const locked = changeLockedPaths(slug);
  const approvedSha = lastCommitTouching(repoRoot, branch, locked);
  const tasksText = has('tasks.md') ? readText(path.join(cdir, 'tasks.md')) : null;
  const unchecked = tasksText !== null ? countUncheckedTasks(tasksText) : null;

  const metaPath = path.join(cdir, '.openspec.yaml');
  let metaText = exists(metaPath) ? readText(metaPath) : '';
  const pr = readPrHint(metaText);

  const topology = resolveTopology({ repoRoot, slug, baseRef: branch, cliMode: opts.mode });
  const isSinglePr = topology.isSinglePr;
  const level = topology.effectiveLevel || 'unlevelled';

  const stage3Label = isSinglePr
    ? '3 spec approval (co-located in single PR; human sign-off at merge)'
    : `3 spec approved on ${branch}`;

  const stage = [
    ['1 explore (draft)', has('explore.md')],
    ['2 proposal.md', has('proposal.md')],
    ['2 spec delta', specFiles.length > 0],
    [stage3Label, isSinglePr ? '~' : Boolean(approvedSha)],
    ['4 tasks complete', unchecked === 0],
  ];

  let next;
  if (!has('explore.md') && !has('proposal.md')) next = `asdlc new ${changeId}`;
  else if (!has('proposal.md') || specFiles.length === 0) next = 'author proposal.md + specs/**';
  else if (isSinglePr) {
    if (!has('tasks.md')) next = `author tasks.md, then run: asdlc apply ${changeId}`;
    else if (unchecked !== 0) next = `asdlc apply ${changeId}, then complete tasks in tasks.md`;
    else next = `asdlc verify ${changeId} && asdlc pr ${changeId} ${branch}`;
  } else if (!approvedSha) {
    next = `run: asdlc lint ${changeId} && asdlc pr ${changeId} (after independent spec review & merge, run: asdlc approve ${changeId})`;
  } else if (unchecked !== 0) {
    next = `asdlc apply ${changeId}, then complete tasks in tasks.md`;
  } else {
    next = `asdlc verify ${changeId}`;
  }

  if (opts.json) {
    const payload = {
      change: slug,
      exists: true,
      level,
      stage: stage.map(([name, ok]) => ({ name, ok: ok === '~' ? true : Boolean(ok) })),
      next,
      checks: {
        explore: has('explore.md'),
        proposal: has('proposal.md'),
        specs: specFiles.length,
        approvedSha,
        tasksComplete: unchecked === 0,
      },
      tasks: parseTaskItems(tasksText),
    };
    if (isSinglePr) {
      payload.mode = 'single-pr';
      payload.approvalTrack = 'colocated';
    }
    if (pr) payload.pr = pr;
    const tasksYamlPath = resolveTasksYamlPath(repoRoot, slug);
    if (exists(tasksYamlPath)) {
      const parsed = parseTasksYaml(readText(tasksYamlPath));
      if (parsed.ok) {
        try {
          const events = loadLedger(repoRoot, slug);
          const dagState = deriveState(events, parsed.doc);
          const { ready, downstreamBlocked } = computeReadySet(dagState, parsed.doc);
          payload.dag = {
            run: dagState.run,
            phase: dagState.phase || null,
            review: dagState.review || null,
            planHash: dagState.planHash,
            ready,
            downstreamBlocked,
            tasks: Object.values(dagState.tasks),
          };
          try {
            payload.dag.planDrift = computePlanDrift(repoRoot, slug, parsed.doc);
          } catch (err) {
            payload.dag.planDrift = { error: err?.message || 'PLAN_DRIFT_FAILED' };
          }
        } catch (err) {
          payload.dag = {
            error: err?.code || 'LEDGER_ERROR',
            message: err?.message || 'failed to load runner ledger',
          };
        }
      }
    }
    jsonOut(payload);
    return 0;
  }

  log.plain(`change: ${slug}`);
  for (const [name, ok] of stage) {
    const mark = ok === '~' ? '~' : (ok ? 'x' : ' ');
    log.plain(`  [${mark}] ${name}`);
  }
  if (pr) {
    log.plain(`PR: ${pr.url || `#${pr.number}`}${pr.type ? ` (${pr.type})` : ''}`);
    if (pr.fixCommand) log.plain(`  review feedback: ${pr.fixCommand}`);
  }
  const tasksYamlPath = resolveTasksYamlPath(repoRoot, slug);
  if (exists(tasksYamlPath)) {
    const parsed = parseTasksYaml(readText(tasksYamlPath));
    if (parsed.ok) {
      try {
        const events = loadLedger(repoRoot, slug);
        const dagState = deriveState(events, parsed.doc);
        log.plain('');
        for (const line of renderDagStatusLines(slug, parsed.doc, dagState, {
          verbose: Boolean(opts.verbose),
        })) {
          log.plain(line);
        }
        const intBranch = dagState?.run?.integrationBranch || null;
        const curBranch = (currentBranch(repoRoot) ?? '').trim();
        if (intBranch) {
          const where = curBranch && curBranch !== intBranch
            ? `isolated integration branch (current checkout: ${curBranch || 'detached'})`
            : 'current checkout';
          log.plain(`Implementation: ${intBranch} — ${where}`);
        }
        if (dagState?.review) {
          log.plain(`Review: ${dagState.review.verdict || 'recorded'} @ ${String(dagState.review.headSha || '').slice(0, 8) || 'unknown'}`);
        }
        if (dagState?.phase === 'pr_pending') {
          log.plain('PR: pending (finish auto-PR via `asdlc go <ID> --auto-pr`, or run `asdlc pr <ID>` from the integration branch)');
        }
      } catch { /* ignore ledger read errors in human status */ }
    }
  }
  log.plain('');
  log.plain(`next: ${next}`);
  return 0;
}

// Portfolio overview across all active (in-flight) changes.
// Deliberately excludes completed/archived changes to keep output compact and scannable.
export function statusPortfolio(opts = {}) {
  const repoRoot = requireRepo(opts);
  const branch = opts.protectedBranch ?? resolveDefaultBranch(repoRoot);
  const cdirRoot = path.join(openspecDir(repoRoot), CHANGES_DIR);

  if (!exists(cdirRoot)) {
    if (opts.json) {
      log.plain(JSON.stringify({ total: 0, active: [] }, null, 2));
      return 0;
    }
    log.plain('No active changes in flight.');
    log.plain('Run: asdlc new "<requirement>"');
    return 0;
  }

  const entries = listDir(cdirRoot).filter((e) => e.isDirectory() && e.name !== 'archive');
  const active = [];

  for (const entry of entries) {
    const slug = entry.name;
    const cdir = path.join(cdirRoot, slug);

    // Skip archived changes
    const metaPath = path.join(cdir, '.openspec.yaml');
    let metaText = exists(metaPath) ? readText(metaPath) : '';
    if (/status:\s*['"]?archived['"]?/i.test(metaText)) continue;

    const has = (f) => exists(path.join(cdir, f));
    const specFiles = exists(path.join(cdir, 'specs'))
      ? walkFiles(path.join(cdir, 'specs')).filter((f) => f.endsWith('spec.md')) : [];

    const topology = resolveTopology({ repoRoot, slug, baseRef: branch, cliMode: opts.mode });
    const isSinglePr = topology.isSinglePr;
    const level = topology.effectiveLevel || 'unlevelled';

    const reqMatch = metaText.match(/^\s*requirement:\s*([^\r\n]+)/m);
    let requirement = reqMatch ? reqMatch[1].trim() : null;
    if (requirement?.startsWith('"') && requirement?.endsWith('"')) {
      try { requirement = JSON.parse(requirement); } catch { /* keep raw */ }
    }

    const locked = changeLockedPaths(slug);
    const approvedSha = lastCommitTouching(repoRoot, branch, locked);
    const tasksText = has('tasks.md') ? readText(path.join(cdir, 'tasks.md')) : null;
  const unchecked = tasksText !== null ? countUncheckedTasks(tasksText) : null;
    const recordedStatus = topology.declaredStatus;

    let stage = '';
    let next = '';

    if (!has('explore.md') && !has('proposal.md')) {
      stage = 'Draft (Explore)';
      next = `asdlc new ${slug}`;
    } else if (!has('proposal.md') || specFiles.length === 0) {
      stage = 'Drafting Specs';
      next = `author proposal.md + specs/**`;
    } else if (isSinglePr) {
      if (!has('tasks.md')) {
        stage = 'Ready for Impl';
        next = `author tasks.md, then run: asdlc apply ${slug}`;
      } else if (unchecked === null) {
        stage = 'Ready for Impl';
        next = `asdlc apply ${slug}`;
      } else if (unchecked > 0) {
        stage = `Implementing (${unchecked} left)`;
        next = `asdlc apply ${slug}`;
      } else {
        stage = 'Ready to Verify';
        next = `asdlc verify ${slug}`;
      }
    } else {
      // Spec-first mode (L2 / L3)
      if (!approvedSha && recordedStatus !== 'ready_for_impl') {
        const prNumMatch = metaText.match(/^\s*prUrl:\s*['"]?.*?\/(?:pull|merge_requests)\/(\d+)/mi);
        const openPrNum = prNumMatch ? prNumMatch[1] : null;
        if (openPrNum) {
          stage = `Spec PR #${openPrNum}`;
          next = `asdlc fix ${openPrNum}`;
        } else {
          stage = 'Spec Review';
          next = `asdlc pr ${slug}`;
        }
      } else if (unchecked === null) {
        stage = 'Spec Approved';
        next = `asdlc apply ${slug}`;
      } else if (unchecked > 0) {
        stage = `Implementing (${unchecked} left)`;
        next = `asdlc apply ${slug}`;
      } else {
        stage = 'Ready to Verify';
        next = `asdlc verify ${slug}`;
      }
    }

    active.push({
      slug,
      level,
      stage,
      next,
      requirement
    });
  }

  active.sort((a, b) => a.slug.localeCompare(b.slug));

  if (active.length === 0) {
    if (opts.json) {
      log.plain(JSON.stringify({ total: 0, active: [] }, null, 2));
      return 0;
    }
    log.plain('No active changes in flight.');
    log.plain('Run: asdlc new "<requirement>"');
    return 0;
  }

  const targetRef = resolveDefaultBranch(repoRoot);
  let pendingArchive = [];
  let readyForReview = [];
  try {
    pendingArchive = findMergedUnarchivedChanges(repoRoot, { targetBranch: targetRef });
  } catch { /* advisory only */ }
  try {
    readyForReview = findReviewReadyChanges(repoRoot, { targetBranch: targetRef });
  } catch { /* advisory only */ }

  if (opts.json) {
    jsonOut({
      total: active.length,
      active,
      readyForReview,
      archivePending: pendingArchive,
    });
    return 0;
  }

  // Render clean, compact table
  log.plain(`Active changes (${active.length} in flight):\n`);

  const colSlug = Math.max(6, ...active.map((a) => a.slug.length));
  const colLevel = 5;
  const colStage = Math.max(5, ...active.map((a) => a.stage.length));
  const maxNext = Math.max(12, ...active.map((a) => a.next.length));
  const termWidth = process.stdout.columns || 100;
  const tableWidth = 2 + colSlug + 2 + colLevel + 2 + colStage + 2 + maxNext;

  const pad = (str, len) => str + ' '.repeat(Math.max(0, len - str.length));

  if (tableWidth > termWidth) {
    for (const a of active) {
      log.plain(`  ${a.slug}  [${a.level}]  ${a.stage}`);
      log.plain(`    next: ${a.next}`);
    }
  } else {
    log.plain(`  ${pad('CHANGE', colSlug)}  ${pad('LEVEL', colLevel)}  ${pad('STAGE', colStage)}  NEXT COMMAND`);
    log.plain(`  ${'-'.repeat(colSlug)}  ${'-'.repeat(colLevel)}  ${'-'.repeat(colStage)}  ${'-'.repeat(Math.max(12, maxNext))}`);

    for (const a of active) {
      log.plain(`  ${pad(a.slug, colSlug)}  ${pad(a.level, colLevel)}  ${pad(a.stage, colStage)}  ${a.next}`);
    }
  }
  if (readyForReview.length > 0) {
    const reminder = formatReviewReadyReminders(readyForReview, { targetRef });
    log.plain('');
    for (const line of reminder.split('\n')) log.plain(line);
  }
  if (pendingArchive.length > 0) {
    log.plain('');
    log.warn(`Archive pending (${pendingArchive.length} merged, unarchived): ${pendingArchive.join(', ')}`);
    log.plain('  These will be auto-archived on the next `asdlc new` (or run: asdlc archive --merged).');
  }
  log.plain('');
  return 0;
}

export function statusMetrics(opts = {}) {
  const repoRoot = requireRepo(opts);
  const days = Number(opts.days) || 30;
  const metrics = computeTeamMetrics(repoRoot, { days });
  metrics.runner = computeRunnerMetrics(repoRoot, { days });
  if (opts.report) {
    const reportPath = path.resolve(repoRoot, opts.report);
    const md = renderMetricsReportMarkdown(metrics);
    const runnerMd = `\n## Runner DAG Metrics (local .sdd/)\n${renderRunnerMetricsDashboard(metrics.runner).split('\n').map((l) => `- ${l}`).join('\n')}\n`;
    writeText(reportPath, `${md.trimEnd()}\n${runnerMd}`);
    if (!opts.json) log.ok(`exported metrics report -> ${opts.report}`);
  }
  if (opts.json) {
    jsonOut(metrics);
  } else {
    log.plain(renderMetricsDashboard(metrics));
    log.plain('');
    log.plain(renderRunnerMetricsDashboard(metrics.runner));
  }
  return 0;
}

export function register(program) {
  program
    .command('status [changeId]')
    .description('show where a change is in the 7 stages + the next command (or portfolio overview if omitted)')
    .option('--protected-branch <ref>', 'branch the approved spec must be merged into', 'origin/main')
    .option('--mode <mode>', 'workflow mode: auto (default) | supervised | spec-first')
    .option('--metrics', 'show team governance metrics & gate friction dashboard')
    .option('--days <count>', 'number of days to aggregate metrics for', '30')
    .option('--report <path>', 'export metrics report to a Markdown file')
    .option('--verbose', 'list every DAG task instead of only non-done tasks')
    .option('--repo-root <path>')
    .option('--json', 'output machine-readable JSON')
    .action((changeId, opts) => {
      if (opts.metrics) {
        process.exitCode = statusMetrics(opts);
      } else {
        process.exitCode = changeId ? statusChange(changeId, opts) : statusPortfolio(opts);
      }
    });
}

