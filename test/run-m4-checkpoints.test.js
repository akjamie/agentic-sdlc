import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runChangeDag } from '../src/run/runner.js';
import { loadLedger, appendEvent, computeEventHash, GENESIS_HASH, LEDGER_FILE } from '../src/run/ledger.js';
import { applyPlanEvolution, computePlanDrift, renderPlanDriftSummary } from '../src/run/plan-evolution.js';
import { computeRunnerMetrics, renderRunnerMetricsDashboard } from '../src/run/metrics.js';
import { sddChangeDir } from '../src/lib/paths.js';
import { parseTasksYaml } from '../src/run/tasks-schema.js';

function makeTmpRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'runner@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Runner Test'], { cwd: dir, stdio: 'ignore' });

  fs.mkdirSync(path.join(dir, 'src', 'a'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'b'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'c'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'openspec', 'changes', 'm4-demo', 'specs', 'core'), { recursive: true });
  fs.mkdirSync(sddChangeDir(dir, 'm4-demo'), { recursive: true });

  fs.writeFileSync(path.join(dir, 'openspec', 'config.yaml'), 'schema: agentic-repo-change\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'a', 'index.js'), 'export const a = 0;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'b', 'index.js'), 'export const b = 0;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'c', 'index.js'), 'export const c = 0;\n', 'utf8');

  const cdir = path.join(dir, 'openspec', 'changes', 'm4-demo');
  fs.writeFileSync(path.join(cdir, 'explore.md'), '# Explore\n', 'utf8');
  fs.writeFileSync(path.join(cdir, 'proposal.md'), `# Proposal: M4 Demo
## Impact
\`\`\`yaml
paths:
  - src/a/**
  - src/b/**
  - src/c/**
\`\`\`
`, 'utf8');
  fs.writeFileSync(path.join(cdir, 'specs', 'core', 'spec.md'), `## Purpose
M4 checkpoint fixture with an acyclic DAG of four independent-ish tasks.
## ADDED Requirements
### Requirement: Core Modules
The system SHALL execute tasks.
#### Scenario: S
- **GIVEN** a
- **WHEN** b
- **THEN** c
- [ ] AC1: A works
- [ ] AC2: B works
- [ ] AC3: A2 works
- [ ] AC4: C works
## Test Strategy
Unit
`, 'utf8');
  fs.writeFileSync(path.join(sddChangeDir(dir, 'm4-demo'), 'tasks.yaml'), `version: 1
tasks:
  - id: T1
    title: Update module A
    ac: [AC1]
    scope: [src/a/**]
  - id: T2
    title: Update module B
    ac: [AC2]
    scope: [src/b/**]
  - id: T3
    title: Combine A and B
    dependsOn: [T1, T2]
    ac: [AC3]
    scope: [src/a/**]
  - id: T4
    title: Integrate into C
    dependsOn: [T3]
    ac: [AC4]
    scope: [src/c/**]
`, 'utf8');

  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: initial fixture'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function commitInWorktree(worktreePath, relFile, content, msg) {
  const full = path.join(worktreePath, relFile);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  execFileSync('git', ['add', relFile], { cwd: worktreePath, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', msg], { cwd: worktreePath, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath, encoding: 'utf8' }).trim();
}

function makeExecutor() {
  return async ({ task, worktreePath }) => {
    const target = task.id === 'T1' ? 'src/a/one.js'
      : task.id === 'T2' ? 'src/b/two.js'
        : task.id === 'T3' ? 'src/a/three.js'
          : 'src/c/four.js';
    const sha = commitInWorktree(worktreePath, target, `export const ${task.id} = true;\n`, `feat: ${task.id}`);
    return { redCommit: sha, greenCommit: sha };
  };
}

test('M4 Guided checkpoints: wave completion pauses, then pre-review pauses, then completes on resume', async () => {
  const repo = makeTmpRepo('asdlc-m4-guided-');
  try {
    // Run 1: wave 1 (T1,T2) executes, then pauses at checkpoint_wave_completed
    const res1 = await runChangeDag('m4-demo', {
      repoRoot: repo,
      concurrency: 2,
      mode: 'guided',
      guidedCheckpoints: true,
      preReviewCheckpoint: true,
      executor: makeExecutor(),
    });
    assert.equal(res1.status, 'paused');
    assert.equal(res1.pausedReason, 'checkpoint_wave_completed');
    assert.equal(res1.state.tasks.T1.status, 'done');
    assert.equal(res1.state.tasks.T2.status, 'done');
    assert.equal(res1.state.tasks.T3.status, 'pending');
    assert.equal(res1.state.tasks.T4.status, 'pending');

    // Run 2 (resume): wave 2 (T3) executes, then pauses at checkpoint_wave_completed again
    const res2 = await runChangeDag('m4-demo', {
      repoRoot: repo,
      concurrency: 2,
      mode: 'guided',
      guidedCheckpoints: true,
      preReviewCheckpoint: true,
      executor: makeExecutor(),
    });
    assert.equal(res2.status, 'paused');
    assert.equal(res2.pausedReason, 'checkpoint_wave_completed');
    assert.equal(res2.state.tasks.T3.status, 'done');
    assert.equal(res2.state.tasks.T4.status, 'pending');

    // Run 3 (resume): wave 3 (T4) executes, then pauses at checkpoint_pre_review
    const res3 = await runChangeDag('m4-demo', {
      repoRoot: repo,
      concurrency: 2,
      mode: 'guided',
      guidedCheckpoints: true,
      preReviewCheckpoint: true,
      executor: makeExecutor(),
    });
    assert.equal(res3.status, 'paused');
    assert.equal(res3.pausedReason, 'checkpoint_pre_review');
    assert.equal(res3.state.tasks.T4.status, 'done');

    // Run 4 (resume): nothing to do -> completes
    const res4 = await runChangeDag('m4-demo', {
      repoRoot: repo,
      concurrency: 2,
      mode: 'guided',
      guidedCheckpoints: true,
      preReviewCheckpoint: true,
      executor: makeExecutor(),
    });
    assert.equal(res4.status, 'completed');

    // Ledger reflects the checkpoint reasons
    const events = loadLedger(repo, 'm4-demo');
    const reasons = events.filter((e) => e.type === 'run.paused').map((e) => e.payload?.reason);
    assert.ok(reasons.includes('checkpoint_wave_completed'));
    assert.ok(reasons.includes('checkpoint_pre_review'));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('M4 goal mode without checkpoints still completes in one run (regression)', async () => {
  const repo = makeTmpRepo('asdlc-m4-goal-');
  try {
    const res = await runChangeDag('m4-demo', {
      repoRoot: repo,
      concurrency: 2,
      mode: 'goal',
      executor: makeExecutor(),
    });
    assert.equal(res.status, 'completed');
    assert.equal(res.pausedReason, null);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('M4 runtime risk escalation: goal pauses to guided when mid-run assessment escalates', async () => {
  const repo = makeTmpRepo('asdlc-m4-escalate-');
  try {
    let calls = 0;
    const res = await runChangeDag('m4-demo', {
      repoRoot: repo,
      concurrency: 2,
      mode: 'goal',
      onRiskCheck: async ({ mergedCount }) => {
        calls += 1;
        if (mergedCount >= 2) return { escalate: true, reason: 'risk_escalated_to_guided:test' };
        return { escalate: false };
      },
      executor: makeExecutor(),
    });
    assert.equal(res.status, 'paused');
    assert.equal(res.pausedReason, 'risk_escalated_to_guided:test');
    assert.ok(calls >= 1);
    const events = loadLedger(repo, 'm4-demo');
    assert.ok(events.some((e) => e.type === 'run.paused' && /risk_escalated_to_guided/.test(e.payload?.reason || '')));

    // Resuming (with the check now returning false) completes the DAG
    const res2 = await runChangeDag('m4-demo', {
      repoRoot: repo,
      concurrency: 2,
      mode: 'goal',
      onRiskCheck: async () => ({ escalate: false }),
      executor: makeExecutor(),
    });
    assert.equal(res2.status, 'completed');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('M4 controlled plan evolution: split + skip re-validate AC coverage/envelope and log ledger events', () => {
  const repo = makeTmpRepo('asdlc-m4-evolve-');
  try {
    // Seed a plan snapshot so drift tracking is active
    appendEvent(repo, 'm4-demo', { runId: 'r0', type: 'run.started', payload: { concurrency: 1 } });
    appendEvent(repo, 'm4-demo', { runId: 'r0', type: 'plan.snapshot', payload: { planHash: 'sha256:baseline' } });

    // Split T4 into two subtasks
    const split = applyPlanEvolution({
      repoRoot: repo,
      slug: 'm4-demo',
      mutations: [{
        type: 'split',
        taskId: 'T4',
        into: [
          { id: 'T4a', ac: ['AC4'], scope: ['src/c/**'] },
          { id: 'T4b', ac: ['AC4'], scope: ['src/c/**'] },
        ],
      }],
      specAcs: [{ id: 'AC1' }, { id: 'AC2' }, { id: 'AC3' }, { id: 'AC4' }],
      impactPaths: ['src/a/**', 'src/b/**', 'src/c/**'],
    });
    assert.equal(split.ok, true);
    const doc = parseTasksYaml(fs.readFileSync(path.join(sddChangeDir(repo, 'm4-demo'), 'tasks.yaml'), 'utf8'));
    assert.equal(doc.ok, true);
    const ids = doc.doc.tasks.map((t) => t.id);
    assert.ok(ids.includes('T4a') && ids.includes('T4b') && !ids.includes('T4'));

    // Illegal mutation: skipping T1 would drop AC1 coverage (no other task covers it)
    const badSkip = applyPlanEvolution({
      repoRoot: repo,
      slug: 'm4-demo',
      mutations: [{ type: 'skip', taskId: 'T1', reason: 'no longer needed' }],
      specAcs: [{ id: 'AC1' }, { id: 'AC2' }, { id: 'AC3' }, { id: 'AC4' }],
      impactPaths: ['src/a/**', 'src/b/**', 'src/c/**'],
    });
    assert.equal(badSkip.ok, false);
    assert.ok(badSkip.errors.some((e) => /AC1/.test(e)));

    // Plan drift is detected after evolution
    const drift = computePlanDrift(repo, 'm4-demo');
    assert.equal(drift.tracked, true);
    assert.equal(drift.drifted, true);
    assert.ok(drift.evolved.length >= 1);
    assert.match(renderPlanDriftSummary(drift), /DIFFERS/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('M4 runner metrics: reports max concurrency, overlap ratio, resume rate, and BLOCKED reasons', async () => {
  const repo = makeTmpRepo('asdlc-m4-metrics-');
  try {
    const res = await runChangeDag('m4-demo', {
      repoRoot: repo,
      concurrency: 2,
      mode: 'goal',
      executor: async ({ task, worktreePath }) => {
        // Simulate parallel overlap with a small sleep
        await new Promise((r) => setTimeout(r, 60));
        const sha = commitInWorktree(worktreePath, `src/${task.id === 'T2' ? 'b' : task.id === 'T3' ? 'a' : task.id === 'T4' ? 'c' : 'a'}/${task.id}.js`, `export const ${task.id} = true;\n`, `feat: ${task.id}`);
        return { greenCommit: sha };
      },
    });
    assert.equal(res.status, 'completed');

    // Force a blocked event for BLOCKED-reason tallying
    appendEvent(repo, 'm4-demo', { runId: 'r-blocked', type: 'blocked', taskId: 'T1', payload: { reason: 'test_blocked' } });

    const metrics = computeRunnerMetrics(repo);
    assert.equal(metrics.changesScanned, 1);
    assert.ok(metrics.runs.completed >= 1);
    assert.equal(metrics.maxObservedConcurrency, 2);
    assert.ok(metrics.overlapRatioVsSerialPct !== null && metrics.overlapRatioVsSerialPct > 0, 'overlap ratio should be positive for a parallel run');
    assert.equal(metrics.blockedReasons.test_blocked, 1);
    assert.match(renderRunnerMetricsDashboard(metrics), /Max observed concurrency/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

function writeRawLedger(repo, slug, events) {
  const dir = sddChangeDir(repo, slug);
  fs.mkdirSync(dir, { recursive: true });
  let prevHash = GENESIS_HASH;
  const lines = events.map((e, i) => {
    const body = {
      v: 1,
      seq: i + 1,
      ts: e.ts,
      runId: e.runId ?? null,
      type: e.type,
      taskId: e.taskId ?? null,
      payload: e.payload ?? {},
      prevHash,
    };
    const record = { ...body, hash: computeEventHash(body) };
    prevHash = record.hash;
    return JSON.stringify(record);
  });
  fs.writeFileSync(path.join(dir, LEDGER_FILE), `${lines.join('\n')}\n`, 'utf8');
}

function daysAgo(n) {
  return new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();
}

test('M4 runner metrics: applies the days window, counts unique interrupted tasks, and totals every pause reason', () => {
  const repo = makeTmpRepo('asdlc-m4-metrics-window-');
  try {
    writeRawLedger(repo, 'old-change', [
      { ts: daysAgo(40), runId: 'r-old', type: 'run.started', payload: { concurrency: 2 } },
      { ts: daysAgo(40), runId: 'r-old', type: 'run.finished', payload: { status: 'completed', maxObservedConcurrency: 2 } },
    ]);
    writeRawLedger(repo, 'fresh-change', [
      { ts: daysAgo(1), runId: 'r-new', type: 'run.started', payload: { concurrency: 2 } },
      { ts: daysAgo(1), runId: 'r-new', type: 'task.started', taskId: 'T1' },
      { ts: daysAgo(1), runId: 'r-new', type: 'task.interrupted', taskId: 'T1', payload: { reason: 'aborted' } },
      { ts: daysAgo(1), runId: 'r-new', type: 'task.interrupted', taskId: 'T1', payload: { reason: 'aborted' } },
      { ts: daysAgo(1), runId: 'r-new', type: 'merged', taskId: 'T1' },
      { ts: daysAgo(1), runId: 'r-new', type: 'run.paused', payload: { reason: 'slot_timeout' } },
    ]);

    const recent = computeRunnerMetrics(repo, { days: 30 });
    assert.equal(recent.changesScanned, 1, 'events older than the window must be excluded');
    assert.equal(recent.runs.total, 1);
    assert.equal(recent.runs.paused, 1, 'slot_timeout pauses must be counted as pauses');
    assert.deepEqual(recent.resume, { interruptedTasks: 1, recoveredTasks: 1, successRatePct: 100 });

    const wide = computeRunnerMetrics(repo, { days: 90 });
    assert.equal(wide.changesScanned, 2, 'a wider window includes the old change');
    assert.equal(wide.runs.completed, 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('M4 plan evolution: split re-points dependents to the last subtask and skip bridges dangling deps', () => {
  const repo = makeTmpRepo('asdlc-m4-evolve-edges-');
  try {
    const tasksYamlPath = path.join(sddChangeDir(repo, 'm4-demo'), 'tasks.yaml');
    fs.writeFileSync(tasksYamlPath, `version: 1
tasks:
  - id: T1
    title: Base A
    ac: [AC1]
    scope: [src/a/**]
  - id: T2
    title: Shared B
    dependsOn: [T1]
    ac: [AC1, AC2]
    scope: [src/a/**]
  - id: T3
    title: Downstream C
    dependsOn: [T2]
    ac: [AC3]
    scope: [src/b/**]
  - id: T4
    title: Downstream D
    dependsOn: [T2]
    ac: [AC4]
    scope: [src/c/**]
`, 'utf8');

    const specAcs = [{ id: 'AC1' }, { id: 'AC2' }, { id: 'AC3' }, { id: 'AC4' }];
    const impactPaths = ['src/a/**', 'src/b/**', 'src/c/**'];

    // Split T2 (T2a -> T2b chain): downstream dependents must wait for T2b (the last).
    const split = applyPlanEvolution({
      repoRoot: repo,
      slug: 'm4-demo',
      specAcs,
      impactPaths,
      mutations: [{
        type: 'split',
        taskId: 'T2',
        into: [
          { id: 'T2a', title: 'part a', ac: ['AC2'], scope: ['src/a/**'] },
          { id: 'T2b', title: 'part b', ac: ['AC1'], scope: ['src/a/**'] },
        ],
      }],
    });
    assert.equal(split.ok, true, split.errors?.join('; '));
    let doc = parseTasksYaml(fs.readFileSync(tasksYamlPath, 'utf8')).doc;
    const byId = Object.fromEntries(doc.tasks.map((t) => [t.id, t]));
    assert.deepEqual(byId.T2b.dependsOn, ['T2a'], 'subtasks chain in order');
    assert.deepEqual(byId.T3.dependsOn, ['T2b'], 'downstream must wait for the LAST subtask');
    assert.deepEqual(byId.T4.dependsOn, ['T2b'], 'downstream must wait for the LAST subtask');

    // Skip T1: T2a must bridge onto T1's prerequisites (none) so no dangling edge remains.
    const skip = applyPlanEvolution({
      repoRoot: repo,
      slug: 'm4-demo',
      specAcs,
      impactPaths,
      mutations: [{ type: 'skip', taskId: 'T1', reason: 'AC1 covered by T2b' }],
    });
    assert.equal(skip.ok, true, skip.errors?.join('; '));
    doc = parseTasksYaml(fs.readFileSync(tasksYamlPath, 'utf8')).doc;
    assert.equal(doc.tasks.some((t) => t.id === 'T1'), false);
    assert.deepEqual(doc.tasks.find((t) => t.id === 'T2a').dependsOn, []);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
