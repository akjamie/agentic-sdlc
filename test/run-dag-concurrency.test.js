import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runChangeDag } from '../src/run/runner.js';
import { appendEvent, loadLedger, deriveState } from '../src/run/ledger.js';
import { tryAcquireSlot, releaseLock } from '../src/run/locks.js';
import { taskBranchName } from '../src/run/worktree.js';
import { runLint } from '../src/commands/lint.js';
import { statusChange } from '../src/commands/status.js';

function makeTmpRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'runner@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Runner Test'], { cwd: dir, stdio: 'ignore' });

  fs.mkdirSync(path.join(dir, 'src', 'a'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'b'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'c'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'openspec', 'changes', 'dag-demo', 'specs', 'core'), { recursive: true });

  fs.writeFileSync(path.join(dir, 'openspec', 'config.yaml'), 'schema: agentic-repo-change\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'a', 'index.js'), 'export const a = 0;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'b', 'index.js'), 'export const b = 0;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'c', 'index.js'), 'export const c = 0;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'test', 'core.test.js'), '// placeholder\n', 'utf8');

  const cdir = path.join(dir, 'openspec', 'changes', 'dag-demo');
  fs.writeFileSync(path.join(cdir, 'explore.md'), '# Explore\n\nExplored core modules src/a, src/b, src/c.\n', 'utf8');
  fs.writeFileSync(path.join(cdir, 'proposal.md'), `# Proposal: DAG Demo

## Impact
\`\`\`yaml
paths:
  - src/a/**
  - src/b/**
  - src/c/**
  - test/core.test.js
\`\`\`
`, 'utf8');

  fs.writeFileSync(path.join(cdir, 'specs', 'core', 'spec.md'), `## Purpose
Core capability spec for testing parallel DAG execution in isolated worktrees.

## ADDED Requirements
### Requirement: Parallel Core Modules
The system SHALL execute independent tasks concurrently and respect dependsOn.

#### Scenario: Concurrent execution
- **GIVEN** independent tasks T1 and T2
- **WHEN** runner starts with concurrency 2
- **THEN** T1 and T2 execute in parallel

- [ ] AC1: Module A is updated (test: test/core.test.js)
- [ ] AC2: Module B is updated (test: test/core.test.js)
- [ ] AC3: Module A2 depends on T1 (test: test/core.test.js)
- [ ] AC4: Module C integrates A and B (test: test/core.test.js)

## Test Strategy
Unit and concurrency integration tests.
`, 'utf8');

  fs.writeFileSync(path.join(cdir, 'tasks.yaml'), `version: 1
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
    title: Follow-up module A
    dependsOn: [T1]
    ac: [AC3]
    scope: [src/a/**]
  - id: T4
    title: Integrate A and B into C
    dependsOn: [T1, T2]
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

test('M1 DAG Runner: executes independent ready tasks concurrently, respects dependsOn, and merges with --no-ff', async () => {
  const repo = makeTmpRepo('asdlc-dag-conc-');
  const timings = {};

  try {
    // Verify runLint passes with tasks.yaml + Impact envelope
    const lintCode = runLint('dag-demo', { repoRoot: repo, json: true });
    assert.equal(lintCode, 0);

    const res = await runChangeDag('dag-demo', {
      repoRoot: repo,
      concurrency: 2,
      executor: async ({ task, worktreePath, env }) => {
        assert.equal(env.ASDLC_TASK_ID, task.id);
        const start = Date.now();
        await new Promise((r) => setTimeout(r, 180));
        const target = task.id === 'T1' ? 'src/a/one.js'
          : task.id === 'T2' ? 'src/b/two.js'
            : task.id === 'T3' ? 'src/a/three.js'
              : 'src/c/four.js';
        const sha = commitInWorktree(worktreePath, target, `export const ${task.id} = true;\n`, `feat: ${task.id}`);
        const end = Date.now();
        timings[task.id] = { start, end };
        return { redCommit: sha, greenCommit: sha, reportDigest: `sha256:${task.id}` };
      },
    });

    assert.equal(res.status, 'completed');
    assert.equal(res.maxObservedConcurrency, 2);

    // Verify genuine time overlap between T1 and T2
    const overlap = Math.min(timings.T1.end, timings.T2.end) - Math.max(timings.T1.start, timings.T2.start);
    assert.ok(overlap > 20, `Expected T1 and T2 to overlap in time, got overlap=${overlap}ms`);

    // Verify dependsOn ordering: T3 after T1; T4 after max(T1, T2)
    assert.ok(timings.T3.start >= timings.T1.end - 5, 'T3 must start after T1');
    assert.ok(timings.T4.start >= Math.max(timings.T1.end, timings.T2.end) - 5, 'T4 must start after T1 & T2');

    // Verify merge --no-ff preserved merge commits on integration branch
    const logOut = execFileSync('git', ['log', '--oneline', res.integrationBranch], { cwd: repo, encoding: 'utf8' });
    assert.match(logOut, /asdlc: merge task T1/);
    assert.match(logOut, /asdlc: merge task T2/);
    assert.match(logOut, /asdlc: merge task T4/);

    // Verify user's main checkout remained untouched on 'main'
    const currentBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    assert.equal(currentBranch, 'main');

    // Verify tasks.md read-only projection was generated and marked [x]
    const tasksMd = fs.readFileSync(path.join(repo, 'openspec', 'changes', 'dag-demo', 'tasks.md'), 'utf8');
    assert.match(tasksMd, /\[x\] T1/);
    assert.match(tasksMd, /\[x\] T4/);

    // Verify status --json works
    const statusCode = statusChange('dag-demo', { repoRoot: repo, json: true });
    assert.equal(statusCode, 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('M1 DAG Runner: failure blocks only dependent subtree while independent branch completes', async () => {
  const repo = makeTmpRepo('asdlc-dag-fail-');
  try {
    const res = await runChangeDag('dag-demo', {
      repoRoot: repo,
      concurrency: 2,
      executor: async ({ task, worktreePath }) => {
        if (task.id === 'T1') {
          return { blocked: true, reason: 'simulated_failure' };
        }
        const sha = commitInWorktree(worktreePath, 'src/b/two.js', 'export const T2 = true;\n', 'feat: T2');
        return { greenCommit: sha };
      },
    });

    assert.equal(res.status, 'blocked');
    assert.equal(res.state.tasks.T1.status, 'blocked');
    assert.equal(res.state.tasks.T2.status, 'done');
    assert.equal(res.state.tasks.T3.status, 'blocked');
    assert.equal(res.state.tasks.T4.status, 'blocked');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('M1 DAG Runner (B1 S1/S3): resumes after mid-task Ctrl-C abort without passing baseRef', async () => {
  const repo = makeTmpRepo('asdlc-dag-s1-');
  try {
    const ac = new AbortController();
    const res1 = await runChangeDag('dag-demo', {
      repoRoot: repo,
      concurrency: 1,
      signal: ac.signal,
      executor: async ({ task, worktreePath, signal }) => {
        if (task.id === 'T1') {
          const sha = commitInWorktree(worktreePath, 'src/a/one.js', 'export const T1 = true;\n', 'feat: T1');
          return { greenCommit: sha };
        }
        // T2 is interrupted mid-execution
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 5000);
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(Object.assign(new Error('Aborted'), { code: 'ABORTED' }));
          }, { once: true });
          setTimeout(() => ac.abort(), 30);
        });
        return {};
      },
    });
    assert.equal(res1.status, 'paused');
    assert.equal(res1.state.tasks.T1.status, 'done');
    assert.equal(res1.state.tasks.T2.status, 'interrupted');

    // Resume WITHOUT passing baseRef: must inherit res1.integrationBranch and re-run T2..T4
    const executedOnResume = [];
    const res2 = await runChangeDag('dag-demo', {
      repoRoot: repo,
      concurrency: 2,
      executor: async ({ task, worktreePath }) => {
        executedOnResume.push(task.id);
        if (task.id === 'T4') {
          // Verify T1's file from run 1 is present in T4's worktree
          assert.equal(fs.existsSync(path.join(worktreePath, 'src', 'a', 'one.js')), true);
        }
        const target = task.id === 'T2' ? 'src/b/two.js'
          : task.id === 'T3' ? 'src/a/three.js'
            : 'src/c/four.js';
        const sha = commitInWorktree(worktreePath, target, `export const ${task.id} = true;\n`, `feat: ${task.id}`);
        return { greenCommit: sha };
      },
    });

    assert.equal(res2.status, 'completed');
    assert.equal(executedOnResume.includes('T1'), false, 'T1 must not be re-run');
    assert.deepEqual(executedOnResume.sort(), ['T2', 'T3', 'T4']);

    const logOut = execFileSync('git', ['log', '--oneline', res2.integrationBranch], { cwd: repo, encoding: 'utf8' });
    assert.match(logOut, /asdlc: merge task T1/);
    assert.match(logOut, /asdlc: merge task T2/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('M1 DAG Runner (B1 S2): recovers and re-runs task stuck in running state from crashed run', async () => {
  const repo = makeTmpRepo('asdlc-dag-s2-');
  try {
    // Simulate a crashed run where T1 was started but never finished
    appendEvent(repo, 'dag-demo', { runId: 'crashed-run', type: 'run.started', payload: { concurrency: 1 } });
    appendEvent(repo, 'dag-demo', { runId: 'crashed-run', type: 'task.started', taskId: 'T1', payload: { workerId: 'worker-0' } });

    const ran = [];
    const res = await runChangeDag('dag-demo', {
      repoRoot: repo,
      concurrency: 2,
      executor: async ({ task, worktreePath }) => {
        ran.push(task.id);
        const target = task.id === 'T1' ? 'src/a/one.js'
          : task.id === 'T2' ? 'src/b/two.js'
            : task.id === 'T3' ? 'src/a/three.js'
              : 'src/c/four.js';
        const sha = commitInWorktree(worktreePath, target, `export const ${task.id} = true;\n`, `feat: ${task.id}`);
        return { greenCommit: sha };
      },
    });

    assert.equal(res.status, 'completed');
    assert.ok(ran.includes('T1'), 'crashed T1 must be re-run');
    const events = loadLedger(repo, 'dag-demo');
    assert.ok(events.some((e) => e.type === 'task.requeued' && e.taskId === 'T1'));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('M1 DAG Runner (B2 S10): Ctrl-C while waiting for contended worker slot pauses cleanly', async () => {
  const repo = makeTmpRepo('asdlc-dag-s10-');
  const heldSlot = tryAcquireSlot(repo, 'worker', { capacity: 1, runId: 'other-change' });
  assert.equal(heldSlot.acquired, true);
  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);

    const res = await runChangeDag('dag-demo', {
      repoRoot: repo,
      concurrency: 1,
      workerPoolCapacity: 1,
      signal: ac.signal,
      executor: async () => ({}),
    });

    assert.equal(res.status, 'paused');
    const events = loadLedger(repo, 'dag-demo');
    assert.ok(events.some((e) => e.type === 'run.paused'));
  } finally {
    releaseLock(heldSlot.handle);
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('M1 DAG Runner (Major 1 & 6): rejects empty executor result and missing Impact envelope', async () => {
  const repo = makeTmpRepo('asdlc-dag-maj1-');
  try {
    // Major 1: empty {} result must NOT mark task done
    const res = await runChangeDag('dag-demo', {
      repoRoot: repo,
      concurrency: 1,
      executor: async () => ({}),
    });
    assert.equal(res.status, 'blocked');
    assert.equal(res.state.tasks.T1.status, 'blocked');
    assert.equal(res.state.tasks.T1.reason, 'missing_green_commit');

    // Major 6a: missing ## Impact fails closed with IMPACT_INVALID
    fs.writeFileSync(path.join(repo, 'openspec', 'changes', 'dag-demo', 'proposal.md'), '# Proposal\nNo impact section.\n', 'utf8');
    await assert.rejects(
      () => runChangeDag('dag-demo', { repoRoot: repo, executor: async () => ({}) }),
      (err) => err.code === 'IMPACT_INVALID'
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('M1 DAG Runner (non-blocking): SLOT_TIMEOUT pauses cleanly and retry branches use attempt suffix', async () => {
  assert.equal(taskBranchName('dag-demo', 'r1', 'T1', 1), 'asdlc/task/dag-demo/r1/T1');
  assert.equal(taskBranchName('dag-demo', 'r1', 'T1', 2), 'asdlc/task/dag-demo/r1/T1-a2');

  const repo = makeTmpRepo('asdlc-dag-slottimeout-');
  const heldSlot = tryAcquireSlot(repo, 'worker', { capacity: 1, runId: 'other-change' });
  assert.equal(heldSlot.acquired, true);
  try {
    const res = await runChangeDag('dag-demo', {
      repoRoot: repo,
      concurrency: 1,
      workerPoolCapacity: 1,
      slotWaitTimeoutMs: 100,
      executor: async () => ({}),
    });
    assert.equal(res.status, 'paused');
    assert.equal(res.state.tasks.T1.status, 'pending');
    const events = loadLedger(repo, 'dag-demo');
    assert.ok(events.some((e) => e.type === 'run.paused' && e.payload?.reason === 'slot_timeout'));
  } finally {
    releaseLock(heldSlot.handle);
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
