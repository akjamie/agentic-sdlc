import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { changeDir, resolveTasksYamlPath, sddRunDir } from '../lib/paths.js';
import { exists, readText, writeText, walkFiles } from '../lib/fs.js';
import { fail } from '../lib/errors.js';
import { git } from '../lib/git.js';
import { loadPolicy } from '../lib/policy.js';
import { parseSpecAcceptanceCriteria } from '../lib/tasks-gen.js';
import {
  acquireChangeLease,
  acquireSlot,
  releaseLock,
  renewLock,
} from './locks.js';
import {
  parseImpactPaths,
  validateImpactEnvelope,
  parseTasksYaml,
  validateTasksDag,
  renderTasksMdProjection,
  syncNativeTasksMdCheckboxes,
} from './tasks-schema.js';
import {
  loadLedger,
  appendEvent,
  deriveState,
  reconcileWithGit,
  writeDagStateSnapshot,
} from './ledger.js';
import {
  ensureIntegrationWorktree,
  createTaskWorktree,
  removeTaskWorktree,
  cleanupRunWorktrees,
  checkWorktreeScope,
  mergeTaskNoFf,
  taskBranchName,
  integrationBranchName,
} from './worktree.js';
import { selectReadyTasks } from './scheduler.js';
import { checkGreenNoTestEdits, runTrustedTestInWorktree, getDirtyWorktreePaths, resolveTrustedTestCommand } from './testing.js';
import { DEFAULT_TASK_TIMEOUT_MS } from './process.js';

function sha256Text(text) {
  return `sha256:${crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')}`;
}

function snapshotInPlaceChangeMetadata(repoRoot, slug) {
  const dirRel = `openspec/changes/${slug}`;
  const paths = new Set();
  for (const out of [
    git(['diff', '--name-only', 'HEAD', '--', dirRel], repoRoot, { allowFail: true }) || '',
    git(['ls-files', '--others', '--exclude-standard', '--', dirRel], repoRoot, { allowFail: true }) || '',
  ]) {
    for (const line of out.split(/\r?\n/)) {
      const rel = line.trim().replace(/\\/g, '/');
      if (!rel) continue;
      if (rel === `${dirRel}/tasks.md`) continue; // regenerated from the ledger at run end
      paths.add(rel);
    }
  }
  const snap = new Map();
  for (const rel of paths) {
    try {
      const full = path.join(repoRoot, rel);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        snap.set(rel, fs.readFileSync(full));
      }
    } catch { /* best-effort snapshot */ }
  }
  return snap;
}

function restoreInPlaceChangeMetadata(repoRoot, snap) {
  if (!snap || snap.size === 0) return;
  for (const [rel, buf] of snap) {
    try {
      const full = path.join(repoRoot, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, buf);
    } catch { /* best-effort restore */ }
  }
}

function commitTreeSha(worktreePath, ref) {
  if (!ref) return null;
  const out = git(['rev-parse', `${ref}^{tree}`], worktreePath, { allowFail: true });
  return out ? out.trim() : null;
}

function tailForContext(text, maxChars = 3000) {
  const s = String(text ?? '').trim();
  if (!s) return '';
  return s.length > maxChars ? s.slice(-maxChars) : s;
}

function writeIntegrationFailureLog(repoRoot, slug, runId, taskId, attempt, intTest) {
  try {
    const runDir = sddRunDir(repoRoot, slug, runId);
    fs.mkdirSync(runDir, { recursive: true });
    const abs = path.join(runDir, `integration-${taskId}-a${attempt}.log`);
    const lines = [
      `task: ${taskId}`,
      `attempt: ${attempt}`,
      `command: ${intTest.command}`,
      `exitCode: ${intTest.exitCode}`,
      `timedOut: ${intTest.timedOut}`,
      `report: ${JSON.stringify(intTest.report)}`,
      '--- STDOUT ---',
      String(intTest.stdout || ''),
      '--- STDERR ---',
      String(intTest.stderr || ''),
      '',
    ];
    fs.writeFileSync(abs, lines.join('\n'), 'utf8');
    return path.relative(repoRoot, abs).replace(/\\/g, '/');
  } catch {
    return null;
  }
}

function buildIntegrationFailureContext(intTest, reason, logPath) {
  return {
    reason,
    exitCode: intTest.exitCode,
    command: intTest.command,
    logPath,
    report: {
      format: intTest.report?.format || 'unknown',
      total: intTest.report?.total ?? 0,
      failures: intTest.report?.failures ?? 0,
      errors: intTest.report?.errors ?? 0,
    },
    outputTail: tailForContext(`${intTest.stdout || ''}\n${intTest.stderr || ''}`, 3000),
  };
}

function loadSpecAcsForChange(cdir) {
  const specsDir = path.join(cdir, 'specs');
  if (!exists(specsDir)) return [];
  const specFiles = walkFiles(specsDir).filter((f) => f.endsWith('spec.md'));
  const all = [];
  for (const rel of specFiles) {
    const acs = parseSpecAcceptanceCriteria(readText(path.join(specsDir, rel)));
    all.push(...acs);
  }
  return all;
}

/**
 * Resolve the base ref for creating a run's integration worktree.
 * Prefers the most recent existing integration branch that actually has commits ahead of
 * `baseRef`; falls back to `HEAD` when the current branch is ahead of `baseRef`, and
 * otherwise uses `baseRef`.
 */
export function resolveIntegrationBaseRef(repoRoot, { baseRef = 'HEAD', existingEvents = [], state = null } = {}) {
  const effectiveBaseRef = baseRef || 'HEAD';
  const candidateBranches = [];
  if (state?.run?.integrationBranch) candidateBranches.push(state.run.integrationBranch);
  for (let i = existingEvents.length - 1; i >= 0; i -= 1) {
    const b = existingEvents[i]?.payload?.integrationBranch;
    if (b && !candidateBranches.includes(b)) candidateBranches.push(b);
  }
  for (const b of candidateBranches) {
    const existsInGit = git(['show-ref', '--verify', '--quiet', `refs/heads/${b}`], repoRoot, { allowFail: true }) !== null;
    if (!existsInGit) continue;
    const aheadCount = Number(git(['rev-list', '--count', `${effectiveBaseRef}..${b}`], repoRoot, { allowFail: true }) || 0);
    if (aheadCount > 0) {
      return b;
    }
  }
  const headAhead = Number(git(['rev-list', '--count', `${effectiveBaseRef}..HEAD`], repoRoot, { allowFail: true }) || 0);
  if (headAhead > 0) {
    return 'HEAD';
  }
  return effectiveBaseRef;
}

/**
 * Execute a Change's `tasks.yaml` DAG using isolated worktrees, cross-process
 * locks/slots, hash-chained event ledger, and deterministic `merge --no-ff`.
 */
export async function runChangeDag(changeId, opts = {}) {
  const {
    repoRoot,
    concurrency = 1,
    workerPoolCapacity = Math.max(concurrency, 2),
    baseRef = null,
    mode = 'guided',
    maxIterations = 2,
    defaultTimeoutMs = DEFAULT_TASK_TIMEOUT_MS,
    postTimeoutGraceMs = 0,
    maxTaskRetries = null,
    lockDir = null,
    slotWaitTimeoutMs = 60000,
    integrationTestEvery = null,
    testSlotCapacity = null,
    testCommandOverride = null,
    signal = null,
    keepWorktrees = false,
    inPlace = false,
    onEvent = null,
    executor = null,
    guidedCheckpoints = false,
    preReviewCheckpoint = false,
    checkpointEvery = 1,
    onRiskCheck = null,
    maxGoalRounds = null,
    onGoalSupervisor = null,
  } = opts;

  if (!repoRoot) fail('runChangeDag requires repoRoot', { code: 'INVALID_ARGS' });
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    fail(`Invalid concurrency '${concurrency}': must be a positive integer`, { code: 'INVALID_ARGS' });
  }
  if (inPlace && concurrency > 1) {
    fail(`--in-place cannot be combined with --concurrency ${concurrency} (requires concurrency=1)`, { code: 'INVALID_ARGS' });
  }
  if (typeof executor !== 'function') {
    fail('runChangeDag requires a task executor function', { code: 'EXECUTOR_MISSING' });
  }

  const slug = String(changeId).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const cdir = changeDir(repoRoot, slug);
  const tasksYamlPath = resolveTasksYamlPath(repoRoot, slug);
  if (!exists(tasksYamlPath)) {
    fail(`'${slug}' missing tasks.yaml`, { code: 'TASKS_YAML_MISSING' });
  }

  const runId = opts.runId || `run-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const startTime = Date.now();

  // 1. Acquire single-writer Change lease (fast-fails with RUN_ALREADY_ACTIVE if held)
  const leaseHandle = acquireChangeLease(repoRoot, slug, { runId, lockDir });
  let missedHeartbeats = 0;
  let leaseLost = false;
  const heartbeatTimer = setInterval(() => {
    if (renewLock(leaseHandle)) {
      missedHeartbeats = 0;
    } else {
      missedHeartbeats += 1;
      if (missedHeartbeats >= 3) leaseLost = true;
    }
  }, 5000);
  if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();

  let mergeQueue = Promise.resolve();
  let maxObservedConcurrency = 0;
  let inPlaceMetadataSnapshot = null;

  try {
    // 2. Parse & validate tasks.yaml + Impact envelope
    const rawTasksYaml = readText(tasksYamlPath);
    const parsed = parseTasksYaml(rawTasksYaml);
    if (!parsed.ok) {
      fail(`Invalid tasks.yaml for '${slug}': ${parsed.errors.join('; ')}`, { code: 'TASKS_YAML_INVALID' });
    }
    const tasksDoc = parsed.doc;
    const planHash = sha256Text(rawTasksYaml);

    const specAcs = loadSpecAcsForChange(cdir);
    const proposalPath = path.join(cdir, 'proposal.md');
    if (!exists(proposalPath)) {
      fail(`'${slug}' missing proposal.md with ## Impact envelope`, { code: 'IMPACT_INVALID' });
    }
    const impact = parseImpactPaths(readText(proposalPath));
    if (!impact.found || impact.error) {
      fail(`Impact envelope invalid for '${slug}': ${impact.error || 'missing Impact YAML paths block'}`, { code: 'IMPACT_INVALID' });
    }
    const policy = loadPolicy(repoRoot, { baseRef: baseRef || 'HEAD' });
    const effectiveIntegrationEvery = integrationTestEvery ?? policy?.runner?.integration_every ?? 0;
    const effectiveTestSlots = testSlotCapacity ?? policy?.runner?.test_slots ?? 1;
    const effectiveMaxGoalRounds = maxGoalRounds ?? policy?.runner?.max_goal_rounds ?? 4;
    const policyRetries = Number(policy?.runner?.max_task_retries);
    const effectiveMaxTaskRetries = Number.isInteger(maxTaskRetries) && maxTaskRetries >= 0
      ? maxTaskRetries
      : (Number.isInteger(policyRetries) && policyRetries >= 0 ? policyRetries : 1);
    const envCheck = validateImpactEnvelope(impact.paths, {
      repoRoot,
      policy,
      specTestPaths: specAcs.map((a) => a.testPath).filter(Boolean),
    });
    if (!envCheck.ok) {
      fail(`Impact envelope invalid for '${slug}': ${envCheck.errors.join('; ')}`, { code: 'IMPACT_INVALID' });
    }
    const impactPaths = impact.paths;

    const dagCheck = validateTasksDag(tasksDoc, { specAcs, impactPaths });
    if (!dagCheck.ok) {
      fail(`tasks.yaml DAG validation failed for '${slug}': ${dagCheck.errors.join('; ')}`, { code: 'DAG_INVALID' });
    }

    // 3. Load ledger, reconcile with Git, and requeue interrupted/crashed tasks
    const existingEvents = loadLedger(repoRoot, slug);
    const state = deriveState(existingEvents, tasksDoc);
    const rec = reconcileWithGit(state, repoRoot);
    const retryContextByTask = new Map();
    for (const ev of existingEvents) {
      if (!ev?.taskId) continue;
      if (ev.type === 'merged') retryContextByTask.delete(ev.taskId);
      if (ev.type === 'task.interrupted' && String(ev.payload?.reason || '').startsWith('integration_test_failed')) {
        retryContextByTask.set(ev.taskId, {
          reason: ev.payload.reason,
          exitCode: ev.payload.exitCode ?? null,
          command: ev.payload.command ?? null,
          logPath: ev.payload.integrationLog ?? null,
          report: ev.payload.report ?? null,
          outputTail: ev.payload.outputTail ?? '',
        });
      }
    }

    const effectiveBaseRef = baseRef || 'HEAD';
    const intBaseRef = resolveIntegrationBaseRef(repoRoot, { baseRef: effectiveBaseRef, existingEvents, state });
    // In-place task cleanup runs `git checkout -f`, which discards uncommitted
    // change metadata written by `applyGuard` (status/specSha/targetBranch) and
    // verification (escalatedInImpl). Preserve those pre-run metadata files so
    // the integration branch keeps its state instead of silently regressing.
    inPlaceMetadataSnapshot = (inPlace && concurrency === 1)
      ? snapshotInPlaceChangeMetadata(repoRoot, slug)
      : null;

    let intWt;
    if (inPlace && concurrency === 1) {
      const intBranch = integrationBranchName(slug, runId);
      // Ensure local git exclude protects runtime .asdlc/ and .sdd/ ledger/locks during in-place execution
      const excludePath = path.join(repoRoot, '.git', 'info', 'exclude');
      try {
        fs.mkdirSync(path.dirname(excludePath), { recursive: true });
        const curExclude = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
        const needed = [
          '.asdlc/',
          '.sdd/**/runner-events.jsonl',
          '.sdd/**/dag-state.json',
  '.sdd/**/single-session.json',
          '.sdd/**/runs/',
          '.sdd/**/tasks.yaml',
          `openspec/changes/${slug}/risk-assessment.yaml`,
          `openspec/changes/${slug}/risk-history.jsonl`,
        ].filter((p) => !curExclude.includes(p));
        if (needed.length > 0) {
          fs.appendFileSync(excludePath, `${curExclude && !curExclude.endsWith('\n') ? '\n' : ''}${needed.join('\n')}\n`, 'utf8');
        }
      } catch { /* ignore */ }
      const co = git(['checkout', '-B', intBranch, intBaseRef], repoRoot, { allowFail: true });
      if (co === null) {
        fail(`Failed to check out integration branch '${intBranch}' from '${intBaseRef}' in '${repoRoot}'`, {
          code: 'GIT_CHECKOUT_FAILED',
          hint: 'Commit or stash uncommitted tracked changes before running asdlc apply/go --in-place.',
        });
      }
      const headSha = (git(['rev-parse', 'HEAD'], repoRoot, { allowFail: true }) || '').trim();
      intWt = { worktreePath: repoRoot, branch: intBranch, headSha, inPlace: true };
    } else {
      intWt = ensureIntegrationWorktree(repoRoot, slug, runId, { baseRef: intBaseRef });
    }

    const emit = (ev) => {
      if (onEvent) onEvent(ev);
    };

    emit(appendEvent(repoRoot, slug, {
      runId,
      type: 'run.started',
      payload: {
        concurrency,
        mode,
        integrationBranch: intWt.branch,
        baseHead: intWt.headSha,
      },
    }));

    if (!state.planHash) {
      emit(appendEvent(repoRoot, slug, {
        runId,
        type: 'plan.snapshot',
        payload: { planHash, taskCount: tasksDoc.tasks.length },
      }));
    }

    // Persist recovery requeues into the ledger so scheduler and status --json agree.
    // Any interrupted or blocked task from a previous run is retried by default on resume
    // (subject to countsAgainstBudget / max_iterations_exhausted).
    const requeuedSet = new Set(rec.downgraded);
    for (const t of Object.values(state.tasks)) {
      if (t.status === 'interrupted' || t.status === 'blocked') {
        requeuedSet.add(t.id);
      }
    }
    let initialGoalPauseReason = null;
    for (const tid of requeuedSet) {
      const prevTask = state.tasks[tid];
      const prevReason = prevTask?.reason || 'recovered_from_previous_run';
      const taskDef = tasksDoc.tasks.find((x) => x.id === tid);
      const iterLimit = taskDef?.maxIterations ?? maxIterations;
      const countsAgainstBudget = /^integration_test_failed/.test(prevReason);
      if (countsAgainstBudget && (prevTask?.iterations || 0) >= iterLimit) {
        const exhaustedReason = `max_iterations_exhausted:${prevTask.iterations} (${prevReason})`;
        emit(appendEvent(repoRoot, slug, {
          runId,
          type: 'blocked',
          taskId: tid,
          payload: { reason: exhaustedReason },
        }));
        if (mode === 'goal' && !initialGoalPauseReason) {
          initialGoalPauseReason = `goal_retry_failed:${tid}:${exhaustedReason}`;
        }
      } else {
        emit(appendEvent(repoRoot, slug, {
          runId,
          type: 'task.requeued',
          taskId: tid,
          payload: { reason: prevReason },
        }));
      }
    }

    // 4. Async DAG scheduling loop
    const inFlight = new Map();
    const activeTaskAborts = new Set();
    const retryCounts = new Map();
    const tasksById = new Map(tasksDoc.tasks.map((t) => [t.id, t]));
    let pauseReason = initialGoalPauseReason;
    let mergedCount = 0;
    // Tree SHA already verified by a post-merge integration test in this run.
    // Used to avoid re-running the final integration gate on the same tree.
    let integrationVerifiedTree = null;
    let wavesSinceCheckpoint = 0;
    let currentWave = new Set();
    let goalRound = 0;
    const goalTaskRetries = new Map();
    let noProgressRounds = 0;
    let prevGoalDoneCount = Object.values(deriveState(loadLedger(repoRoot, slug), tasksDoc).tasks)
      .filter((t) => t.status === 'done' || t.status === 'skipped').length;

    const launchTask = async (task) => {
      let workerSlot = null;
      let wt = null;
      let started = false;
      let preserveTaskBranch = false;
      const taskAbort = new AbortController();
      activeTaskAborts.add(taskAbort);
      const onParentAbort = () => taskAbort.abort();
      if (signal) signal.addEventListener('abort', onParentAbort, { once: true });

      const configuredTimeoutMs = task.timeoutMs ?? defaultTimeoutMs;
      const timeoutMs = configuredTimeoutMs;
      const watchdogTimeoutMs = configuredTimeoutMs + Math.max(0, Number(postTimeoutGraceMs) || 0);
      let timer = null;
      let timedOut = false;

      try {
        workerSlot = await acquireSlot(repoRoot, 'worker', {
          capacity: workerPoolCapacity,
          runId,
          lockDir,
          waitTimeoutMs: slotWaitTimeoutMs,
          signal,
        });

        const attempt = (retryCounts.get(task.id) || 0) + 1;
        if (concurrency === 1) {
          const taskBranch = taskBranchName(slug, runId, task.id, attempt);
          const baseSha = git(['rev-parse', intWt.branch], intWt.worktreePath, { allowFail: true })?.trim()
            || git(['rev-parse', 'HEAD'], intWt.worktreePath).trim();
          git(['checkout', '-B', taskBranch, baseSha], intWt.worktreePath);
          wt = { worktreePath: intWt.worktreePath, branch: taskBranch, baseSha, sharedIntegration: true };
        } else {
          wt = createTaskWorktree(repoRoot, slug, runId, task.id, { fromRef: intWt.branch, attempt });
        }
        const workerId = `worker-${workerSlot.target}`;

        emit(appendEvent(repoRoot, slug, {
          runId,
          type: 'task.started',
          taskId: task.id,
          payload: {
            workerId,
            worktreePath: wt.worktreePath,
            taskBranch: wt.branch,
            baseSha: wt.baseSha,
          },
        }));
        started = true;

        const specSlice = specAcs
          .filter((a) => (task.ac || []).includes(a.id))
          .map((a) => `${a.id}: ${a.text}${a.testPath ? ` (test: ${a.testPath})` : ''}`);
        const latestBeforeStart = deriveState(loadLedger(repoRoot, slug), tasksDoc);
        const dependencySummary = (task.dependsOn || []).map((depId) => {
          const dt = latestBeforeStart.tasks[depId];
          return `${depId} (${dt?.title || depId}): merged=${dt?.mergeCommit?.slice(0, 8) || 'none'}`;
        });

        const retryContext = retryContextByTask.get(task.id) || null;
        const execPromise = Promise.resolve(executor({
          task,
          slug,
          runId,
          workerId,
          worktreePath: wt.worktreePath,
          taskBranch: wt.branch,
          baseSha: wt.baseSha,
          baseRef: effectiveBaseRef,
          specSlice,
          dependencySummary,
          testSlotCapacity: effectiveTestSlots,
          env: { ASDLC_TASK_ID: task.id },
          signal: taskAbort.signal,
          timeoutMs: configuredTimeoutMs,
          attempt,
          retryContext,
        }));

        const timeoutPromise = watchdogTimeoutMs > 0
          ? new Promise((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              taskAbort.abort();
              reject(Object.assign(new Error(`Task '${task.id}' timed out after ${timeoutMs}ms`), { code: 'TASK_TIMEOUT' }));
            }, watchdogTimeoutMs);
          })
          : null;

        const result = timeoutPromise
          ? await Promise.race([execPromise, timeoutPromise])
          : await execPromise;

        if (result?.specGap) {
          emit(appendEvent(repoRoot, slug, {
            runId,
            type: 'spec_gap',
            taskId: task.id,
            payload: { reason: result.reason || 'spec_gap' },
          }));
          return;
        }

        if (result?.blocked) {
          emit(appendEvent(repoRoot, slug, {
            runId,
            type: 'blocked',
            taskId: task.id,
            payload: {
              reason: result.reason || 'blocked',
              ...(Array.isArray(result.dirtyPaths) && result.dirtyPaths.length > 0 ? { dirtyPaths: result.dirtyPaths } : {}),
            },
          }));
          return;
        }

        // Scope guard on worktree diff
        const scopeIgnore = intWt.inPlace ? [`openspec/changes/${slug}/`, '.sdd/', '.asdlc/'] : [];
        const scopeCheck = checkWorktreeScope(wt.worktreePath, wt.baseSha, task.scope, { ignorePrefixes: scopeIgnore });
        if (!scopeCheck.ok) {
          const preview = scopeCheck.violations.slice(0, 5);
          const more = scopeCheck.violations.length > 5 ? ` (+${scopeCheck.violations.length - 5} more)` : '';
          emit(appendEvent(repoRoot, slug, {
            runId,
            type: 'blocked',
            taskId: task.id,
            payload: {
              reason: `scope_violation: ${preview.join(', ')}${more}`,
            },
          }));
          return;
        }

        if (result?.redCommit) {
          emit(appendEvent(repoRoot, slug, {
            runId,
            type: 'red.recorded',
            taskId: task.id,
            payload: {
              commitSha: result.redCommit,
              reportDigest: result.redReportDigest || null,
              testCmdHash: result.testCmdHash || null,
              testFileTreeHash: result.testFileTreeHash || null,
            },
          }));
        }

        if (!result?.greenCommit) {
          emit(appendEvent(repoRoot, slug, {
            runId,
            type: 'blocked',
            taskId: task.id,
            payload: { reason: 'missing_green_commit' },
          }));
          return;
        }

        const greenOnBranch = git(
          ['merge-base', '--is-ancestor', result.greenCommit, wt.branch],
          wt.worktreePath,
          { allowFail: true }
        ) !== null;
        if (!greenOnBranch) {
          emit(appendEvent(repoRoot, slug, {
            runId,
            type: 'blocked',
            taskId: task.id,
            payload: { reason: `green_commit_not_on_branch:${result.greenCommit}` },
          }));
          return;
        }

        if (result?.redReport && !result.redReport.isValidRed) {
          emit(appendEvent(repoRoot, slug, {
            runId,
            type: 'blocked',
            taskId: task.id,
            payload: { reason: `invalid_red_report:${result.redReport.errorKind || 'not_assertion_failure'}` },
          }));
          return;
        }

        if (result?.redCommit && result?.greenCommit && result.redCommit !== result.greenCommit) {
          const greenGuard = checkGreenNoTestEdits(wt.worktreePath, result.redCommit);
          if (!greenGuard.ok) {
            emit(appendEvent(repoRoot, slug, {
              runId,
              type: 'blocked',
              taskId: task.id,
              payload: { reason: `green_modified_test_files: ${greenGuard.modifiedTests.join(', ')}` },
            }));
            return;
          }
        }

        emit(appendEvent(repoRoot, slug, {
          runId,
          type: 'green.recorded',
          taskId: task.id,
          payload: {
            commitSha: result.greenCommit,
            reportDigest: result.greenReportDigest || result.reportDigest || null,
            testCmdHash: result.testCmdHash || null,
            testFileTreeHash: result.testFileTreeHash || null,
          },
        }));

        // Serialized merge queue (merge --no-ff only)
        await new Promise((resolveMerge, rejectMerge) => {
          mergeQueue = mergeQueue.then(async () => {
            if (leaseLost) {
              emit(appendEvent(repoRoot, slug, {
                runId,
                type: 'task.interrupted',
                taskId: task.id,
                payload: { reason: 'lease_lost' },
              }));
              resolveMerge();
              return;
            }
            if (wt.sharedIntegration) {
              git(['checkout', '-q', intWt.branch], intWt.worktreePath);
            }
            const preMergeHead = (git(['rev-parse', 'HEAD'], intWt.worktreePath, { allowFail: true }) || '').trim() || wt.baseSha;
            const merged = result?.alreadySatisfied
              ? { ok: true, mergeCommit: result.greenCommit }
              : mergeTaskNoFf(intWt.worktreePath, wt.branch, task.id);
            const mergeNoop = Boolean(result?.alreadySatisfied)
              || (merged.ok && merged.mergeCommit === preMergeHead);
            if (merged.ok) {
              mergedCount += 1;
              const mergedEvent = {
                runId,
                type: 'merged',
                taskId: task.id,
                payload: {
                  mergeCommit: merged.mergeCommit,
                  taskBranch: wt.branch,
                  ...(mergeNoop ? { noop: true } : {}),
                  ...(result?.harnessStats ? { harnessStats: result.harnessStats } : {}),
                },
              };
              let integrationPassed = true;
              if (effectiveIntegrationEvery > 0 && mergedCount % effectiveIntegrationEvery === 0) {
                const mergedTree = commitTreeSha(intWt.worktreePath, merged.mergeCommit || 'HEAD');
                const greenTree = commitTreeSha(intWt.worktreePath, result?.greenCommit);
                let trustedCommand = testCommandOverride;
                if (!trustedCommand) {
                  try {
                    trustedCommand = resolveTrustedTestCommand(repoRoot, {
                      baseRef: effectiveBaseRef,
                      worktreePath: intWt.worktreePath,
                    }).command;
                  } catch { trustedCommand = null; }
                }
                const reuseVerifiedTree = Boolean(
                  result?.reportDigest
                  && result?.testCmdHash
                  && trustedCommand
                  && result.testCmdHash === sha256Text(trustedCommand)
                  && mergedTree
                  && greenTree
                  && mergedTree === greenTree
                );
                if (reuseVerifiedTree) {
                  // Serial/clean merges keep the exact tree the task's green trusted test
                  // already verified. Re-running the identical suite here would be pure
                  // duplicate work; concurrent merges produce a new tree, so they still
                  // go through the post-merge integration gate below.
                  mergedEvent.payload.integration = 'reused_verified_task_tree';
                } else {
                const intTest = await runTrustedTestInWorktree({
                  repoRoot,
                  worktreePath: intWt.worktreePath,
                  baseRef: effectiveBaseRef,
                  taskId: `${task.id}-integration`,
                  runId,
                  lockDir,
                  testSlotCapacity: effectiveTestSlots,
                  signal,
                  commandOverride: testCommandOverride,
                });
                if (!intTest.report.passed) {
                  integrationPassed = false;
                  const intFailReason = `integration_test_failed:exit_${intTest.exitCode}`;
                  const integrationLog = writeIntegrationFailureLog(repoRoot, slug, runId, task.id, attempt, intTest);
                  const failureContext = buildIntegrationFailureContext(intTest, intFailReason, integrationLog);
                  retryContextByTask.set(task.id, failureContext);
                  const integrationFields = {
                    exitCode: intTest.exitCode,
                    command: intTest.command,
                    integrationLog,
                    report: failureContext.report,
                    outputTail: failureContext.outputTail,
                  };
                  if (mergeNoop) {
                    // No commit was introduced by this task; never revert the pre-existing base commit.
                    const baseReason = `integration_baseline_failed:exit_${intTest.exitCode}`;
                    emit(appendEvent(repoRoot, slug, {
                      runId,
                      type: 'blocked',
                      taskId: task.id,
                      payload: { reason: baseReason, preMergeHead, ...integrationFields },
                    }));
                    if (!pauseReason) {
                      pauseReason = baseReason;
                      for (const c of activeTaskAborts) {
                        if (c !== taskAbort) c.abort();
                      }
                    }
                  } else {
                    // Revert only the real merge commit introduced above and verify the tree is restored.
                    const revertOut = git(['revert', '-m', '1', '--no-edit', merged.mergeCommit], intWt.worktreePath, { allowFail: true });
                    if (revertOut === null) {
                      git(['revert', '--abort'], intWt.worktreePath, { allowFail: true });
                      const revertFailReason = `integration_revert_failed:exit_${intTest.exitCode}`;
                      emit(appendEvent(repoRoot, slug, {
                        runId,
                        type: 'blocked',
                        taskId: task.id,
                        payload: { reason: revertFailReason, mergeCommit: merged.mergeCommit, preMergeHead, ...integrationFields },
                      }));
                      if (!pauseReason) {
                        pauseReason = revertFailReason;
                        for (const c of activeTaskAborts) {
                          if (c !== taskAbort) c.abort();
                        }
                      }
                    } else {
                      const revertedTreeMatches = git(
                        ['diff', '--quiet', preMergeHead, 'HEAD'],
                        intWt.worktreePath,
                        { allowFail: true }
                      ) !== null;
                      if (!revertedTreeMatches) {
                        git(['reset', '--hard', preMergeHead], intWt.worktreePath, { allowFail: true });
                        const mismatchReason = `integration_revert_mismatch:exit_${intTest.exitCode}`;
                        emit(appendEvent(repoRoot, slug, {
                          runId,
                          type: 'blocked',
                          taskId: task.id,
                          payload: { reason: mismatchReason, mergeCommit: merged.mergeCommit, preMergeHead, ...integrationFields },
                        }));
                        if (!pauseReason) {
                          pauseReason = mismatchReason;
                          for (const c of activeTaskAborts) {
                            if (c !== taskAbort) c.abort();
                          }
                        }
                      } else {
                        const revertCommit = (git(['rev-parse', 'HEAD'], intWt.worktreePath, { allowFail: true }) || '').trim();
                        emit(appendEvent(repoRoot, slug, {
                          runId,
                          type: 'task.interrupted',
                          taskId: task.id,
                          payload: {
                            reason: intFailReason,
                            revertedMerge: merged.mergeCommit,
                            revertCommit: revertCommit || null,
                            ...integrationFields,
                          },
                        }));
                        if (mode === 'goal') {
                          const prevAttempt = retryCounts.get(task.id) || 0;
                          const iterLimit = task.maxIterations ?? maxIterations;
                          if (prevAttempt + 1 < iterLimit) {
                            retryCounts.set(task.id, prevAttempt + 1);
                            emit(appendEvent(repoRoot, slug, {
                              runId,
                              type: 'task.requeued',
                              taskId: task.id,
                              payload: {
                                reason: intFailReason,
                                retryAttempt: prevAttempt + 2,
                                maxAttempts: iterLimit,
                                integrationLog,
                              },
                            }));
                          } else {
                            const exhaustedReason = `max_iterations_exhausted:${prevAttempt + 1} (${intFailReason})`;
                            emit(appendEvent(repoRoot, slug, {
                              runId,
                              type: 'blocked',
                              taskId: task.id,
                              payload: {
                                reason: exhaustedReason,
                                attempt: prevAttempt + 1,
                                maxAttempts: iterLimit,
                                ...integrationFields,
                              },
                            }));
                            if (!pauseReason) {
                              pauseReason = `goal_retry_failed:${task.id}:${exhaustedReason}`;
                              for (const c of activeTaskAborts) {
                                if (c !== taskAbort) c.abort();
                              }
                            }
                          }
                        } else {
                          pauseReason = 'integration_test_failed';
                        }
                      }
                    }
                  }
                }
                if (intTest.report.passed && mergedTree) {
                  integrationVerifiedTree = mergedTree;
                }
                }
              }
              if (integrationPassed) {
                retryContextByTask.delete(task.id);
                emit(appendEvent(repoRoot, slug, mergedEvent));
              }
              resolveMerge();
              return;
            }

            if (merged.noChanges) {
              emit(appendEvent(repoRoot, slug, {
                runId,
                type: 'blocked',
                taskId: task.id,
                payload: { reason: 'no_changes_to_merge' },
              }));
              resolveMerge();
              return;
            }

            // Merge conflict: preserve task branch so red/green evidence SHAs remain reachable
            preserveTaskBranch = true;
            const attempts = (retryCounts.get(task.id) || 0) + 1;
            retryCounts.set(task.id, attempts);
            const limit = task.maxIterations ?? maxIterations;
            if (attempts >= limit) {
              const conflictReason = `merge_conflict_after_${attempts}_attempts`;
              emit(appendEvent(repoRoot, slug, {
                runId,
                type: 'blocked',
                taskId: task.id,
                payload: { reason: conflictReason },
              }));
              if (mode === 'goal' && !pauseReason) {
                pauseReason = `goal_retry_failed:${task.id}:${conflictReason}`;
                for (const c of activeTaskAborts) {
                  if (c !== taskAbort) c.abort();
                }
              }
            }
            resolveMerge();
          }).catch(rejectMerge);
        });
      } catch (err) {
        const isAborted = err?.code === 'ABORTED' || taskAbort.signal.aborted || signal?.aborted;
        const isSlotTimeout = err?.code === 'SLOT_TIMEOUT';
        if (err?.code === 'HARNESS_QUOTA_EXCEEDED') {
          const stage = err.stage || (err.role === 'review' ? 'review' : 'impl');
          const reason = `harness_quota_exceeded:${stage}${err.harness ? `:${err.harness}` : ''}`;
          if (!pauseReason) {
            pauseReason = reason;
            for (const c of activeTaskAborts) {
              if (c !== taskAbort) c.abort();
            }
          }
          emit(appendEvent(repoRoot, slug, {
            runId,
            type: 'blocked',
            taskId: task.id,
            payload: { reason, ...(err.detail ? { detail: err.detail } : {}) },
          }));
        } else if (err?.code === 'HARNESS_STALLED') {
          const stallMs = Number(err.stallTimeoutMs) || 0;
          emit(appendEvent(repoRoot, slug, {
            runId,
            type: 'blocked',
            taskId: task.id,
            payload: { reason: stallMs > 0 ? `stalled_${stallMs}ms` : 'stalled' },
          }));
        } else if (timedOut || err?.code === 'TASK_TIMEOUT' || err?.code === 'HARNESS_TIMEOUT') {
          // Watchdog abort sets taskAbort.signal.aborted; classify timeout BEFORE user/parent abort.
          emit(appendEvent(repoRoot, slug, {
            runId,
            type: 'blocked',
            taskId: task.id,
            payload: { reason: `timeout_${timeoutMs}ms` },
          }));
        } else if (isAborted || isSlotTimeout) {
          if (isSlotTimeout) pauseReason = 'slot_timeout';
          if (started) {
            emit(appendEvent(repoRoot, slug, {
              runId,
              type: 'task.interrupted',
              taskId: task.id,
              payload: { reason: isSlotTimeout ? 'slot_timeout' : 'aborted' },
            }));
          }
        } else {
          emit(appendEvent(repoRoot, slug, {
            runId,
            type: 'blocked',
            taskId: task.id,
            payload: { reason: err?.message || 'task_failed' },
          }));
        }
      } finally {
        activeTaskAborts.delete(taskAbort);
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onParentAbort);
        if (wt) {
          if (wt.sharedIntegration) {
            git(['checkout', '-f', '-q', intWt.branch], intWt.worktreePath, { allowFail: true });
            const inPlaceIgnore = intWt.inPlace ? [`openspec/changes/${slug}/`, '.sdd/', '.asdlc/'] : [];
            for (const rel of getDirtyWorktreePaths(intWt.worktreePath, { ignorePrefixes: inPlaceIgnore })) {
              try { fs.rmSync(path.join(intWt.worktreePath, rel), { recursive: true, force: true }); } catch { /* ignore */ }
            }
            if (!preserveTaskBranch && wt.branch) {
              git(['branch', '-D', wt.branch], repoRoot, { allowFail: true });
            }
          } else {
            removeTaskWorktree(repoRoot, wt.worktreePath, preserveTaskBranch ? null : wt.branch);
          }
        }
        if (workerSlot) releaseLock(workerSlot);
      }
    };

    while (true) {
      if (leaseLost) {
        if (inFlight.size > 0) {
          await Promise.allSettled(inFlight.values());
        }
        emit(appendEvent(repoRoot, slug, {
          runId,
          type: 'run.paused',
          payload: { reason: 'lease_lost' },
        }));
        fail(`lost Change lease for '${slug}' after consecutive heartbeat failures`, { code: 'LEASE_LOST' });
      }
      if (signal?.aborted || pauseReason) {
        if (inFlight.size > 0) {
          await Promise.allSettled(inFlight.values());
        }
        emit(appendEvent(repoRoot, slug, {
          runId,
          type: 'run.paused',
          payload: { reason: pauseReason || 'aborted' },
        }));
        break;
      }

      const events = loadLedger(repoRoot, slug);
      const loopState = deriveState(events, tasksDoc);
      // Preserve pending status for tasks awaiting retry after merge conflict
      for (const [tid, count] of retryCounts.entries()) {
        if (loopState.tasks[tid]?.status === 'running' && count > 0) {
          loopState.tasks[tid].status = 'pending';
        }
      }

      const { selected, downstreamBlocked } = selectReadyTasks(tasksDoc, loopState, {
        concurrency,
        runningTaskIds: [...inFlight.keys()],
      });

      // Goal mode: if any task is already exhausted/failed-after-retry while other
      // work is ready or in flight, pause immediately instead of running the rest
      // of the DAG against a broken integration base. When nothing else is pending,
      // fall through to the convergence block so anti-thrashing reasons stay intact.
      if (mode === 'goal' && !pauseReason && (selected.length > 0 || inFlight.size > 0)) {
        const fatalBlocked = Object.values(loopState.tasks || {}).find((t) => {
          if (t.status !== 'blocked') return false;
          const reason = String(t.reason || '');
          if (reason === 'upstream_dependency_blocked' || reason === 'spec_gap') return false;
          if (/^max_iterations_exhausted/.test(reason)) return true;
          return (goalTaskRetries.get(t.id) || 0) >= effectiveMaxTaskRetries;
        });
        if (fatalBlocked) {
          pauseReason = `goal_retry_failed:${fatalBlocked.id}:${fatalBlocked.reason || 'blocked'}`;
          for (const c of activeTaskAborts) c.abort();
          continue;
        }
      }

      for (const blockedId of downstreamBlocked) {
        if (loopState.tasks[blockedId]?.status === 'pending') {
          emit(appendEvent(repoRoot, slug, {
            runId,
            type: 'blocked',
            taskId: blockedId,
            payload: { reason: 'upstream_dependency_blocked' },
          }));
        }
      }

      // M4 wave boundary: the previously launched wave has fully settled and a fresh
      // wave is ready to start. Evaluate guided checkpoints / runtime risk escalation
      // BEFORE launching, so a pause leaves the next wave untouched. A task counts as
      // still running only while the ledger says so (merge events can land a tick
      // before its promise settles).
      const ledgerRunning = [...inFlight.keys()].filter((tid) => {
        const st = loopState.tasks[tid]?.status;
        return st === 'running' || st === 'pending';
      });
      const waveSettled = ledgerRunning.length === 0 && currentWave.size > 0;
      if (waveSettled && selected.length > 0) {
        wavesSinceCheckpoint += 1;
        if (guidedCheckpoints && mergedCount > 0 && checkpointEvery > 0 && wavesSinceCheckpoint % checkpointEvery === 0) {
          pauseReason = 'checkpoint_wave_completed';
        }
        // M4 runtime risk escalation (goal -> guided): a mid-run diff/risk assessment may
        // force an immediate pause into guided mode (SDD §6 legality matrix).
        if (mode === 'goal' && typeof onRiskCheck === 'function' && !pauseReason) {
          let risk = null;
          try {
            risk = await onRiskCheck({ slug, repoRoot, mergedCount });
          } catch {
            risk = null; // advisory check: deterministic gates still protect the run
          }
          if (risk?.escalate) {
            pauseReason = risk.reason || 'risk_escalated_to_guided';
          }
        }
        if (pauseReason) continue; // top of loop records the pause and exits
      }

      if (selected.length === 0 && ledgerRunning.length === 0) {
        if (signal?.aborted || pauseReason) continue;

        // Final risk assessment for goal mode: nothing else will run this session.
        if (mode === 'goal' && typeof onRiskCheck === 'function') {
          let risk = null;
          try {
            risk = await onRiskCheck({ slug, repoRoot, mergedCount });
          } catch {
            risk = null;
          }
          if (risk?.escalate) {
            pauseReason = risk.reason || 'risk_escalated_to_guided';
            continue;
          }
        }

        // Outer Goal-Mode Convergence Loop + Anti-Thrashing Circuit Breaker + Meta-Supervisor
        if (mode === 'goal' && !signal?.aborted && !pauseReason) {
          // `loopState` predates the downstream-blocked events just appended above;
          // reload so the convergence round requeues those tasks together with their failed dependency.
          const convergenceState = deriveState(loadLedger(repoRoot, slug), tasksDoc);
          const allTasksList = Object.values(convergenceState.tasks || {});
          const doneCountNow = allTasksList.filter((t) => t.status === 'done' || t.status === 'skipped').length;
          const nonUpstreamBlocked = allTasksList.filter(
            (t) => t.status === 'blocked'
              && t.reason !== 'upstream_dependency_blocked'
              && t.reason !== 'spec_gap'
              && !/^max_iterations_exhausted/.test(String(t.reason || ''))
          );
          const upstreamBlocked = allTasksList.filter(
            (t) => t.status === 'blocked' && t.reason === 'upstream_dependency_blocked'
          );
          const exhaustedBlocked = allTasksList.filter(
            (t) => t.status === 'blocked' && /^max_iterations_exhausted/.test(String(t.reason || ''))
          );

          if (exhaustedBlocked.length > 0) {
            const first = exhaustedBlocked[0];
            pauseReason = `goal_retry_failed:${first.id}:${first.reason || 'blocked'}`;
            continue;
          }

          if (nonUpstreamBlocked.length > 0 && goalRound < effectiveMaxGoalRounds) {
            if (doneCountNow > prevGoalDoneCount) {
              noProgressRounds = 0;
            } else {
              noProgressRounds += 1;
            }
            prevGoalDoneCount = doneCountNow;

            if (noProgressRounds >= 2) {
              // Anti-thrashing circuit breaker: 2 consecutive outer rounds with 0 net progress
              pauseReason = 'anti_thrashing_no_progress';
              continue;
            }

            // Goal mode may retry a blocked task, but if the retry still fails we pause
            // for a human instead of silently cycling or advancing with a broken dependency.
            const retryExhausted = nonUpstreamBlocked.filter(
              (t) => (goalTaskRetries.get(t.id) || 0) >= effectiveMaxTaskRetries
            );
            if (retryExhausted.length > 0) {
              const first = retryExhausted[0];
              pauseReason = `goal_retry_failed:${first.id}:${first.reason || 'blocked'}`;
              for (const c of activeTaskAborts) c.abort();
              continue;
            }

            if ((noProgressRounds >= 1 || nonUpstreamBlocked.length >= 2) && typeof onGoalSupervisor === 'function') {
              let supervisorResult;
              try {
                supervisorResult = await onGoalSupervisor({
                  slug,
                  repoRoot,
                  runId,
                  integrationBranch: intWt.branch,
                  worktreePath: intWt.worktreePath,
                  blockedTasks: nonUpstreamBlocked,
                  tasksDoc,
                  round: goalRound + 1,
                });
              } catch (err) {
                if (err?.code === 'HARNESS_QUOTA_EXCEEDED') {
                  const stage = err.stage || (err.role === 'review' ? 'review' : 'impl');
                  pauseReason = `harness_quota_exceeded:${stage}${err.harness ? `:${err.harness}` : ''}`;
                  continue;
                }
                supervisorResult = { ok: false, reason: err?.message || 'supervisor_callback_failed' };
              }
              if (supervisorResult?.ok === false) {
                pauseReason = `goal_supervisor_failed:${supervisorResult.reason || 'unknown_reason'}`;
                continue;
              }
            }

            goalRound += 1;
            for (const bt of nonUpstreamBlocked) {
              goalTaskRetries.set(bt.id, (goalTaskRetries.get(bt.id) || 0) + 1);
            }
            for (const bt of [...nonUpstreamBlocked, ...upstreamBlocked]) {
              retryCounts.delete(bt.id);
              emit(appendEvent(repoRoot, slug, {
                runId,
                type: 'task.requeued',
                taskId: bt.id,
                payload: { reason: `goal_outer_round_${goalRound}` },
              }));
            }
            currentWave = new Set();
            continue;
          }
          if (nonUpstreamBlocked.length > 0) {
            pauseReason = `goal_rounds_exhausted:${goalRound}/${effectiveMaxGoalRounds}`;
            continue;
          }
        }

        break;
      }

      if (selected.length > 0) {
        currentWave = new Set(selected);
        for (const taskId of selected) {
          const task = tasksById.get(taskId);
          if (!task) continue;
          const p = launchTask(task).finally(() => {
            inFlight.delete(taskId);
          });
          inFlight.set(taskId, p);
        }
      }

      if (inFlight.size > maxObservedConcurrency) {
        maxObservedConcurrency = inFlight.size;
      }

      await Promise.race(inFlight.values());
    }

    const preFinalEvents = loadLedger(repoRoot, slug);
    const preFinalState = deriveState(preFinalEvents, tasksDoc);
    const preAllDone = Object.values(preFinalState.tasks).every((t) => t.status === 'done' || t.status === 'skipped');
    let isPaused = Boolean(signal?.aborted || pauseReason);
    let integrationFailed = false;
    const lastRunTerminal = [...preFinalEvents].reverse().find((e) => e.type === 'run.paused' || e.type === 'run.finished');
    const prevRunFailedFinalInt = lastRunTerminal?.type === 'run.paused' && lastRunTerminal?.payload?.reason === 'final_integration_test_failed';

    const finalTreeSha = commitTreeSha(intWt.worktreePath, 'HEAD');
    const finalAlreadyIntegrationVerified = Boolean(
      finalTreeSha && integrationVerifiedTree && integrationVerifiedTree === finalTreeSha
    );
    if (
      !isPaused
      && preAllDone
      && effectiveIntegrationEvery > 0
      && (mergedCount > 0 || prevRunFailedFinalInt)
      && (prevRunFailedFinalInt || !finalAlreadyIntegrationVerified)
    ) {
      let finalIntTest = await runTrustedTestInWorktree({
        repoRoot,
        worktreePath: intWt.worktreePath,
        baseRef: effectiveBaseRef,
        taskId: 'final-integration',
        runId,
        lockDir,
        testSlotCapacity: effectiveTestSlots,
        signal,
        commandOverride: testCommandOverride,
        requireClean: true,
      });
      if (!finalIntTest.report.passed && mode === 'goal' && typeof executor === 'function' && !signal?.aborted) {
        try {
          await Promise.resolve(executor({
            task: {
              id: 'final-integration-fix',
              title: 'Self-heal final integration test failure',
              ac: [],
              files: impactPaths,
              verify: '',
              dependsOn: [],
            },
            slug,
            runId,
            workerId: 'worker-self-heal',
            worktreePath: intWt.worktreePath,
            baseSha: git(['rev-parse', 'HEAD'], intWt.worktreePath, { allowFail: true })?.trim() || '',
            specSlice: [],
            dependencySummary: [],
            feedback: `Final integration test failed (exit ${finalIntTest.exitCode}). Fix the failing integration tests without weakening assertions or editing openspec/.`,
            signal,
          }));
          const dirtyInt = (git(['status', '--porcelain'], intWt.worktreePath, { allowFail: true }) || '').trim();
          if (dirtyInt) {
            git(['add', '-u'], intWt.worktreePath, { allowFail: true });
            git(['commit', '-m', `fix(${slug}): self-heal final integration test failure`], intWt.worktreePath, { allowFail: true });
          }
          finalIntTest = await runTrustedTestInWorktree({
            repoRoot,
            worktreePath: intWt.worktreePath,
            baseRef: effectiveBaseRef,
            taskId: 'final-integration-retry',
            runId,
            lockDir,
            testSlotCapacity: effectiveTestSlots,
            signal,
            commandOverride: testCommandOverride,
            requireClean: true,
          });
        } catch { /* fall through to pause */ }
      }
      if (!finalIntTest.report.passed) {
        integrationFailed = true;
        isPaused = true;
        pauseReason = 'final_integration_test_failed';
        emit(appendEvent(repoRoot, slug, {
          runId,
          type: 'run.paused',
          payload: { reason: 'final_integration_test_failed', exitCode: finalIntTest.exitCode },
        }));
      } else {
        integrationVerifiedTree = commitTreeSha(intWt.worktreePath, 'HEAD') || finalTreeSha;
      }
    }

    const finalEvents = loadLedger(repoRoot, slug);
    const finalState = deriveState(finalEvents, tasksDoc);
    const allDone = !integrationFailed && Object.values(finalState.tasks).every((t) => t.status === 'done' || t.status === 'skipped');

    // M4 guided pre-review checkpoint: pause once per completed run so a human can
    // review the integration branch before the independent review session runs.
    if (!isPaused && allDone && preReviewCheckpoint && mergedCount > 0) {
      isPaused = true;
      pauseReason = 'checkpoint_pre_review';
      emit(appendEvent(repoRoot, slug, {
        runId,
        type: 'run.paused',
        payload: { reason: pauseReason },
      }));
    }

    const finalStatus = isPaused ? 'paused' : (allDone ? 'completed' : 'blocked');

    if (!isPaused) {
      emit(appendEvent(repoRoot, slug, {
        runId,
        type: 'run.finished',
        payload: {
          status: finalStatus,
          maxObservedConcurrency,
          durationMs: Date.now() - startTime,
        },
      }));
    }

    // Sync native OpenSpec tasks.md checkboxes in-place (preserving native format),
    // or generate projection if tasks.md does not exist, and write .sdd/ dag-state.json.
    const refreshedState = deriveState(loadLedger(repoRoot, slug), tasksDoc);
    const nativeTasksMdPath = path.join(cdir, 'tasks.md');
    if (exists(nativeTasksMdPath)) {
      const existingMd = readText(nativeTasksMdPath);
      if (!existingMd.includes('[READ-ONLY PROJECTION]')) {
        writeText(nativeTasksMdPath, syncNativeTasksMdCheckboxes(existingMd, tasksDoc, refreshedState));
      } else {
        writeText(nativeTasksMdPath, renderTasksMdProjection(slug, tasksDoc, refreshedState));
      }
    } else {
      writeText(nativeTasksMdPath, renderTasksMdProjection(slug, tasksDoc, refreshedState));
    }
    writeDagStateSnapshot(repoRoot, slug, refreshedState);

    return {
      runId,
      slug,
      status: finalStatus,
      pausedReason: pauseReason || null,
      maxObservedConcurrency,
      integrationBranch: intWt.branch,
      state: refreshedState,
      durationMs: Date.now() - startTime,
    };
  } finally {
    if (inPlaceMetadataSnapshot) restoreInPlaceChangeMetadata(repoRoot, inPlaceMetadataSnapshot);
    clearInterval(heartbeatTimer);
    if (!keepWorktrees) {
      cleanupRunWorktrees(repoRoot, slug, runId);
    }
    releaseLock(leaseHandle);
  }
}
