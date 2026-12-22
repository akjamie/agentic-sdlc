import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runChangeDag } from '../src/run/runner.js';
import { createHarnessExecutor, getHarnessAdapter, invokeHarness, isQuotaErrorText, runReviewFixLoop } from '../src/run/harness.js';
import { ensureTasksYamlForApply, runGoalSupervisorStep, runV2ApplyPipeline } from '../src/commands/apply.js';

function gitExec(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function setupTempRepo(slug = 'demo-goal') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-goal-loop-'));
  gitExec(['init', '-b', 'main'], dir);
  gitExec(['config', 'user.email', 'test@example.com'], dir);
  gitExec(['config', 'user.name', 'Test'], dir);

  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'openspec', 'changes', slug, 'specs', 'cap'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.sdd', 'changes', slug), { recursive: true });
  fs.mkdirSync(path.join(dir, '.asdlc'), { recursive: true });

  fs.writeFileSync(path.join(dir, '.gitignore'), '.asdlc/\n.sdd/**/runs/\n.sdd/**/runner-events.jsonl\n.sdd/**/dag-state.json\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0', type: 'module', scripts: { test: 'node --test' } }, null, 2), 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'test', 'a.test.js'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { a } from '../src/a.js';\ntest('a', () => assert.equal(a, 1));\n", 'utf8');
  fs.writeFileSync(path.join(dir, '.asdlc', 'policy.yaml'), 'version: 1\ntest:\n  runner: node --test\n  allow_unstructured: true\n', 'utf8');

  fs.writeFileSync(path.join(dir, 'openspec', 'changes', slug, 'proposal.md'), [
    `# Change: ${slug}`,
    '',
    '## Impact',
    '```yaml',
    'paths:',
    '  - src/a.js',
    '  - src/helper.js',
    '  - test/a.test.js',
    '```',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(dir, 'openspec', 'changes', slug, 'specs', 'cap', 'spec.md'), [
    '## ADDED Requirements',
    '### Requirement: R1',
    '#### Scenario: S1',
    '- **AC1**: works (test: test/a.test.js)',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(dir, 'openspec', 'changes', slug, 'tasks.md'), '- [ ] T1\n- [ ] T2\n', 'utf8');
  fs.writeFileSync(path.join(dir, '.sdd', 'changes', slug, 'tasks.yaml'), [
    'version: 1',
    'tasks:',
    '  - id: T1',
    '    title: Task 1',
    '    ac: [AC1]',
    '    scope: [src/a.js, test/a.test.js]',
    '  - id: T2',
    '    title: Task 2',
    '    dependsOn: [T1]',
    '    ac: [AC1]',
    '    scope: [src/a.js, test/a.test.js]',
  ].join('\n'), 'utf8');

  gitExec(['add', '-A'], dir);
  gitExec(['commit', '-m', 'chore: init'], dir);
  return dir;
}

test('Harness Executor: alreadySatisfied baseline task binds testCmdHash from baseline run', async () => {
  const dir = setupTempRepo('goal-noop-hash');
  try {
    const noopAdapter = {
      id: 'mock-noop',
      command: process.execPath,
      useStdin: true,
      buildArgs: () => ['-e', "let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>console.log(JSON.stringify({ sessionId: 'noop-sess' })));"],
    };
    const executor = createHarnessExecutor({
      harness: 'opencode',
      repoRoot: dir,
      slug: 'goal-noop-hash',
      mode: 'goal',
      testCommandOverride: `${JSON.stringify(process.execPath)} -e "console.log('TAP version 13\\nok 1 - pass')"`,
      adapterOverride: noopAdapter,
    });
    const baseSha = gitExec(['rev-parse', 'HEAD'], dir);
    const res = await executor({
      task: { id: 'T1', title: 'Already satisfied', ac: ['AC1'], scope: ['src/a.js', 'test/a.test.js'] },
      worktreePath: dir,
      baseSha,
      baseRef: 'main',
      runId: 'noop-run',
      env: {},
    });
    assert.equal(res.alreadySatisfied, true);
    assert.ok(res.reportDigest, 'baseline test must bind reportDigest');
    assert.ok(res.testCmdHash, 'alreadySatisfied must bind testCmdHash from baseline trusted test');
    assert.ok(res.testFileTreeHash, 'alreadySatisfied must bind testFileTreeHash');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('goal mode outer convergence loop requeues blocked task and completes downstream DAG', async () => {
  const dir = setupTempRepo('goal-conv');
  try {
    let t1Calls = 0;
    const res = await runChangeDag('goal-conv', {
      repoRoot: dir,
      baseRef: 'main',
      mode: 'goal',
      concurrency: 1,
      executor: async ({ task, worktreePath }) => {
        if (task.id === 'T1') {
          t1Calls += 1;
          if (t1Calls === 1) {
            return { blocked: true, reason: 'trusted_test_failed:assertion' };
          }
          fs.writeFileSync(path.join(worktreePath, 'src', 'a.js'), 'export const a = 2;\n', 'utf8');
          gitExec(['add', 'src/a.js'], worktreePath);
          gitExec(['commit', '-m', 'feat(T1): update a'], worktreePath);
          return { greenCommit: gitExec(['rev-parse', 'HEAD'], worktreePath), reportDigest: 'sha256:t1' };
        }
        fs.writeFileSync(path.join(worktreePath, 'src', 'a.js'), 'export const a = 3;\n', 'utf8');
        gitExec(['add', 'src/a.js'], worktreePath);
        gitExec(['commit', '-m', 'feat(T2): update a'], worktreePath);
        return { greenCommit: gitExec(['rev-parse', 'HEAD'], worktreePath), reportDigest: 'sha256:t2' };
      },
    });
    assert.equal(t1Calls, 2);
    assert.equal(res.status, 'completed', JSON.stringify(res.state.tasks));
    assert.equal(res.state.tasks.T1.status, 'done');
    assert.equal(res.state.tasks.T2.status, 'done');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('goal mode anti-thrashing circuit breaker invokes supervisor and halts after 2 zero-progress rounds', async () => {
  const dir = setupTempRepo('goal-breaker');
  try {
    let supCalls = 0;
    const res = await runChangeDag('goal-breaker', {
      repoRoot: dir,
      baseRef: 'main',
      mode: 'goal',
      concurrency: 1,
      onGoalSupervisor: async () => {
        supCalls += 1;
      },
      executor: async () => ({ blocked: true, reason: 'trusted_test_failed:assertion' }),
    });
    assert.ok(supCalls >= 1, 'supervisor should be invoked on zero-progress round');
    assert.equal(res.status, 'paused');
    assert.equal(res.pausedReason, 'anti_thrashing_no_progress');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('guided mode remains fail-closed on blocked task without outer convergence loop', async () => {
  const dir = setupTempRepo('guided-strict');
  try {
    let t1Calls = 0;
    let supCalls = 0;
    const res = await runChangeDag('guided-strict', {
      repoRoot: dir,
      baseRef: 'main',
      mode: 'guided',
      concurrency: 1,
      onGoalSupervisor: async () => { supCalls += 1; },
      executor: async () => {
        t1Calls += 1;
        return { blocked: true, reason: 'trusted_test_failed:assertion' };
      },
    });
    assert.equal(t1Calls, 1);
    assert.equal(supCalls, 0);
    assert.equal(res.status, 'blocked');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('goal mode pauses with a visible reason when the meta-supervisor rejects or fails its repair', async () => {
  const dir = setupTempRepo('goal-supervisor-failed');
  try {
    let supervisorCalls = 0;
    const res = await runChangeDag('goal-supervisor-failed', {
      repoRoot: dir,
      baseRef: 'main',
      mode: 'goal',
      concurrency: 1,
      onGoalSupervisor: async () => {
        supervisorCalls += 1;
        return { ok: false, reason: 'supervisor_scope_violation' };
      },
      executor: async () => ({ blocked: true, reason: 'trusted_test_failed:assertion' }),
    });
    assert.equal(supervisorCalls, 1);
    assert.equal(res.status, 'paused');
    assert.equal(res.pausedReason, 'goal_supervisor_failed:supervisor_scope_violation');
    assert.equal(res.state.tasks.T1.status, 'blocked');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runGoalSupervisorStep commits new untracked files and rolls back scope violations or failed tests', async () => {
  const dir = setupTempRepo('sup-step');
  try {
    const hCfg = { harness: 'opencode', implModel: null };
    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'docs', 'keep.docx'), 'unrelated user file', 'utf8');

    // 1. New untracked file inside Impact envelope + passing trusted test -> committed
    const okRes = await runGoalSupervisorStep({
      slug: 'sup-step',
      repoRoot: dir,
      baseBranch: 'main',
      runId: 'r1',
      integrationBranch: 'main',
      integrationWorktreePath: dir,
      hCfg,
      worktreePath: dir,
      harnessInvoker: async ({ cwd }) => {
        fs.writeFileSync(path.join(cwd, 'src', 'helper.js'), 'export const h = 1;\n', 'utf8');
        return { exitCode: 0 };
      },
      testRunner: async () => ({ report: { passed: true } }),
    });
    assert.equal(okRes.ok, true);
    assert.ok(gitExec(['ls-files', 'src/helper.js'], dir), 'new file should be tracked and committed');
    assert.equal(gitExec(['ls-files', 'docs/keep.docx'], dir), '', 'pre-existing user files must not be staged');
    assert.equal(fs.readFileSync(path.join(dir, 'docs', 'keep.docx'), 'utf8'), 'unrelated user file');

    // 2. Out-of-envelope edit -> rolled back
    const headBeforeScope = gitExec(['rev-parse', 'HEAD'], dir);
    const scopeRes = await runGoalSupervisorStep({
      slug: 'sup-step',
      repoRoot: dir,
      baseBranch: 'main',
      runId: 'r2',
      integrationBranch: 'main',
      integrationWorktreePath: dir,
      hCfg,
      worktreePath: dir,
      harnessInvoker: async ({ cwd }) => {
        fs.writeFileSync(path.join(cwd, 'README.md'), 'outside impact\n', 'utf8');
        return { exitCode: 0 };
      },
      testRunner: async () => ({ report: { passed: true } }),
    });
    assert.equal(scopeRes.ok, false);
    assert.equal(scopeRes.reason, 'supervisor_scope_violation');
    assert.equal(gitExec(['rev-parse', 'HEAD'], dir), headBeforeScope);

    // 3. Failed trusted test -> rolled back
    const failTestRes = await runGoalSupervisorStep({
      slug: 'sup-step',
      repoRoot: dir,
      baseBranch: 'main',
      runId: 'r3',
      integrationBranch: 'main',
      integrationWorktreePath: dir,
      hCfg,
      worktreePath: dir,
      harnessInvoker: async ({ cwd }) => {
        fs.writeFileSync(path.join(cwd, 'src', 'a.js'), 'export const a = 999;\n', 'utf8');
        return { exitCode: 0 };
      },
      testRunner: async () => ({ report: { passed: false } }),
    });
    assert.equal(failTestRes.ok, false);
    assert.equal(failTestRes.reason, 'supervisor_trusted_test_failed');
    assert.equal(gitExec(['rev-parse', 'HEAD'], dir), headBeforeScope);

    // 4. Locked spec files are rejected even if the Impact envelope is edited to include them.
    const lockedPath = path.join(dir, 'openspec', 'changes', 'sup-step', 'proposal.md');
    const originalProposal = fs.readFileSync(lockedPath, 'utf8');
    fs.writeFileSync(lockedPath, originalProposal.replace('  - src/helper.js', '  - src/helper.js\n  - openspec/changes/sup-step/proposal.md'), 'utf8');
    gitExec(['add', lockedPath], dir);
    gitExec(['commit', '-m', 'test: include proposal in fixture impact'], dir);
    const lockedHead = gitExec(['rev-parse', 'HEAD'], dir);
    const lockedRes = await runGoalSupervisorStep({
      slug: 'sup-step',
      repoRoot: dir,
      baseBranch: 'main',
      runId: 'r4',
      integrationBranch: 'main',
      integrationWorktreePath: dir,
      hCfg,
      harnessInvoker: async ({ cwd }) => {
        fs.writeFileSync(path.join(cwd, 'openspec', 'changes', 'sup-step', 'proposal.md'), `${originalProposal}# unauthorized edit\n`, 'utf8');
      },
      testRunner: async () => ({ report: { passed: true } }),
    });
    assert.equal(lockedRes.ok, false);
    assert.equal(lockedRes.reason, 'supervisor_locked_path_violation');
    assert.equal(gitExec(['rev-parse', 'HEAD'], dir), lockedHead);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('harness adapters expose accurate supportsSessionResume capability', () => {
  assert.equal(getHarnessAdapter('claude').supportsSessionResume, true);
  assert.equal(getHarnessAdapter('opencode').supportsSessionResume, true);
  assert.equal(getHarnessAdapter('codex').supportsSessionResume, false);
  assert.equal(getHarnessAdapter('agy').supportsSessionResume, false);
});

test('goal mode repairs an invalid Red commit and hands prior changes to stateless harnesses', async () => {
  const dir = setupTempRepo('goal-red-heal');
  const promptCapture = path.join(os.tmpdir(), `asdlc-goal-red-prompt-${process.pid}.txt`);
  try {
    const adapter = {
      id: 'mock-stateless',
      command: process.execPath,
      useStdin: true,
      supportsSessionResume: false,
      buildArgs: () => ['-e', [
        "const fs = require('node:fs');",
        "const { execFileSync } = require('node:child_process');",
        "(async () => { let prompt = ''; for await (const chunk of process.stdin) prompt += chunk;",
        "const commit = (file, content, message) => { fs.writeFileSync(file, content); execFileSync('git', ['add', file]); execFileSync('git', ['commit', '-m', message]); };",
        `if (prompt.includes('CRITICAL TDD CORRECTION')) { fs.writeFileSync(process.env.CAPTURE_PROMPT, prompt); commit('test/a.test.js', fs.readFileSync('test/a.test.js', 'utf8').replace('a, 1', 'a, 2'), 'test: expect corrected behavior'); commit('src/a.js', 'export const a = 2;\\n', 'fix: implement corrected behavior'); }`,
        "else { commit('src/a.js', 'export const a = 1; // first attempt\\n', 'test: invalid red attempt'); commit('src/extra.js', 'export const extra = true;\\n', 'feat: first attempt green'); }",
        "console.log(JSON.stringify({ sessionId: 'mock-stateless-session' }));",
        "})().catch((err) => { console.error(err); process.exitCode = 1; });",
      ].join(' ')],
    };
    const executor = createHarnessExecutor({
      harness: 'opencode',
      repoRoot: dir,
      slug: 'goal-red-heal',
      mode: 'goal',
      testCommandOverride: 'node --test test/a.test.js',
      adapterOverride: adapter,
    });
    const baseSha = gitExec(['rev-parse', 'HEAD'], dir);
    const result = await executor({
      task: { id: 'T1', title: 'Repair behavior', ac: ['AC1'], scope: ['src/**', 'test/**'] },
      worktreePath: dir,
      baseSha,
      baseRef: 'main',
      runId: 'red-heal-run',
      env: { CAPTURE_PROMPT: promptCapture },
    });

    assert.ok(fs.existsSync(promptCapture), 'Red self-heal should run for an invalid Red commit');
    assert.notEqual(result.blocked, true, JSON.stringify(result));
    assert.ok(result.redCommit);
    assert.ok(result.redReportDigest);
    assert.ok(result.greenCommit);
    const repairPrompt = fs.readFileSync(promptCapture, 'utf8');
    assert.match(repairPrompt, /Prior attempt changes \(stateless harness context\)/);
    assert.match(repairPrompt, /first attempt/);
  } finally {
    try { fs.rmSync(promptCapture, { force: true }); } catch { /* best-effort temp cleanup */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('integration failure after alreadySatisfied pauses without reverting the base commit', async () => {
  const dir = setupTempRepo('goal-noop-integration');
  try {
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'export const a = 2;\n', 'utf8');
    gitExec(['add', 'src/a.js'], dir);
    gitExec(['commit', '-m', 'chore: sentinel base work'], dir);
    const baseSha = gitExec(['rev-parse', 'HEAD'], dir);
    const res = await runChangeDag('goal-noop-integration', {
      repoRoot: dir,
      baseRef: 'main',
      mode: 'goal',
      concurrency: 1,
      inPlace: true,
      integrationTestEvery: 1,
      testCommandOverride: `${JSON.stringify(process.execPath)} -e "console.error('int fail'); process.exit(1)"`,
      executor: async () => ({
        alreadySatisfied: true,
        greenCommit: baseSha,
        reportDigest: 'sha256:noop',
      }),
    });
    assert.equal(res.status, 'paused');
    assert.equal(res.pausedReason, 'integration_baseline_failed:exit_1');
    assert.equal(res.state.tasks.T1.reason, 'integration_baseline_failed:exit_1');
    assert.equal(gitExec(['rev-parse', 'HEAD'], dir), baseSha, 'base commit must not be reverted or moved');
    assert.match(fs.readFileSync(path.join(dir, 'src', 'a.js'), 'utf8'), /a = 2/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('goal mode pauses immediately when integration retries are exhausted and skips other ready tasks', async () => {
  const dir = setupTempRepo('goal-int-exhausted');
  try {
    fs.writeFileSync(path.join(dir, '.sdd', 'changes', 'goal-int-exhausted', 'tasks.yaml'), [
      'version: 1',
      'tasks:',
      '  - id: T1',
      '    title: Task 1',
      '    ac: [AC1]',
      '    scope: [src/helper.js]',
      '  - id: T2',
      '    title: Task 2',
      '    ac: [AC1]',
      '    scope: [src/a.js]',
    ].join('\n'), 'utf8');
    gitExec(['add', '.sdd/changes/goal-int-exhausted/tasks.yaml'], dir);
    gitExec(['commit', '-m', 'test: independent tasks fixture'], dir);
    let t1Calls = 0;
    let t2Calls = 0;
    const retryContexts = [];
    const res = await runChangeDag('goal-int-exhausted', {
      repoRoot: dir,
      baseRef: 'main',
      mode: 'goal',
      concurrency: 1,
      inPlace: true,
      integrationTestEvery: 1,
      testCommandOverride: `${JSON.stringify(process.execPath)} -e "console.error('int fail'); process.exit(1)"`,
      executor: async ({ task, worktreePath, retryContext }) => {
        if (task.id === 'T2') {
          t2Calls += 1;
          return { blocked: true, reason: 'should_not_run' };
        }
        t1Calls += 1;
        retryContexts.push(retryContext || null);
        fs.writeFileSync(path.join(worktreePath, 'src', 'helper.js'), `export const helper = ${t1Calls};\n`, 'utf8');
        gitExec(['add', 'src/helper.js'], worktreePath);
        gitExec(['commit', '-m', `feat(T1): helper attempt ${t1Calls}`], worktreePath);
        return { greenCommit: gitExec(['rev-parse', 'HEAD'], worktreePath), reportDigest: 'sha256:t1' };
      },
    });
    assert.equal(t1Calls, 2, 'T1 should get its bounded integration retry');
    assert.equal(t2Calls, 0, 'ready T2 must not start after T1 integration retries are exhausted');
    assert.equal(retryContexts.length, 2);
    assert.equal(retryContexts[0], null, 'first attempt has no prior failure context');
    const retryCtx = retryContexts[1];
    assert.ok(retryCtx, 'second attempt must receive integration failure context');
    assert.equal(retryCtx.reason, 'integration_test_failed:exit_1');
    assert.equal(retryCtx.exitCode, 1);
    assert.match(retryCtx.outputTail, /int fail/);
    assert.match(String(retryCtx.logPath), /integration-T1-a1\.log$/);
    assert.ok(fs.existsSync(path.join(dir, retryCtx.logPath)), 'integration failure log must be persisted');
    assert.match(fs.readFileSync(path.join(dir, retryCtx.logPath), 'utf8'), /int fail/);
    assert.equal(res.status, 'paused');
    assert.match(res.pausedReason, /^goal_retry_failed:T1:max_iterations_exhausted:2 \(integration_test_failed:exit_1\)$/);
    assert.equal(res.state.tasks.T1.status, 'blocked');
    assert.equal(res.state.tasks.T2.status, 'pending');
    const events = fs.readFileSync(path.join(dir, '.sdd', 'changes', 'goal-int-exhausted', 'runner-events.jsonl'), 'utf8')
      .split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(
      events.some((e) => e.type === 'merged' && e.taskId === 'T1'),
      false,
      'a task must not be recorded as merged until its integration test passes',
    );
    assert.ok(
      events.some((e) => e.type === 'task.interrupted' && e.taskId === 'T1' && /integration-T1-a1\.log$/.test(String(e.payload?.integrationLog || ''))),
      'integration failure details must be recorded in the ledger for resume context',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('goal mode pauses with a stage reason when a task still fails after its retry', async () => {
  const dir = setupTempRepo('goal-retry-fail');
  try {
    // Independent T2 finishes between T1's two failed attempts so anti-thrashing does not mask the retry cap.
    fs.writeFileSync(path.join(dir, '.sdd', 'changes', 'goal-retry-fail', 'tasks.yaml'), [
      'version: 1',
      'tasks:',
      '  - id: T1',
      '    title: Task 1',
      '    ac: [AC1]',
      '    scope: [src/a.js]',
      '  - id: T2',
      '    title: Task 2',
      '    ac: [AC1]',
      '    scope: [src/helper.js]',
    ].join('\n'), 'utf8');
    gitExec(['add', '.sdd/changes/goal-retry-fail/tasks.yaml'], dir);
    gitExec(['commit', '-m', 'test: independent T1/T2 scopes'], dir);

    let t1Calls = 0;
    let t2Calls = 0;
    const res = await runChangeDag('goal-retry-fail', {
      repoRoot: dir,
      baseRef: 'main',
      mode: 'goal',
      concurrency: 2,
      executor: async ({ task, worktreePath }) => {
        if (task.id === 'T1') {
          t1Calls += 1;
          return { blocked: true, reason: 'trusted_test_failed:assertion' };
        }
        t2Calls += 1;
        fs.writeFileSync(path.join(worktreePath, 'src', 'helper.js'), 'export const helper = true;\n', 'utf8');
        gitExec(['add', 'src/helper.js'], worktreePath);
        gitExec(['commit', '-m', 'feat(T2): helper'], worktreePath);
        return { greenCommit: gitExec(['rev-parse', 'HEAD'], worktreePath), reportDigest: 'sha256:t2' };
      },
    });
    assert.equal(t1Calls, 2, 'T1 should be retried exactly once');
    assert.equal(t2Calls, 1);
    assert.equal(res.status, 'paused');
    assert.match(res.pausedReason, /^goal_retry_failed:T1:trusted_test_failed:assertion$/);
    assert.equal(res.state.tasks.T1.status, 'blocked');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runner reports watchdog timeout as blocked timeout_<ms>ms, not interrupted aborted', async () => {
  const dir = setupTempRepo('goal-watchdog-timeout');
  try {
    fs.writeFileSync(path.join(dir, '.sdd', 'changes', 'goal-watchdog-timeout', 'tasks.yaml'), [
      'version: 1',
      'tasks:',
      '  - id: T1',
      '    title: Task 1',
      '    ac: [AC1]',
      '    scope: [src/a.js]',
      '    timeoutMs: 80',
    ].join('\n'), 'utf8');
    gitExec(['add', '.sdd/changes/goal-watchdog-timeout/tasks.yaml'], dir);
    gitExec(['commit', '-m', 'test: watchdog fixture'], dir);
    let sawAbort = false;
    const res = await runChangeDag('goal-watchdog-timeout', {
      repoRoot: dir,
      baseRef: 'main',
      mode: 'guided',
      concurrency: 1,
      executor: async ({ signal }) => {
        signal.addEventListener('abort', () => { sawAbort = true; });
        await new Promise(() => {});
      },
    });
    assert.equal(sawAbort, true);
    assert.equal(res.state.tasks.T1.status, 'blocked');
    assert.equal(res.state.tasks.T1.reason, 'timeout_80ms');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('goal mode pauses immediately on harness quota errors with impl/review stage reason', async () => {
  const dir = setupTempRepo('goal-quota');
  try {
    const quotaErr = Object.assign(new Error('quota exceeded'), {
      code: 'HARNESS_QUOTA_EXCEEDED',
      stage: 'impl',
      role: 'impl',
      harness: 'opencode',
      detail: 'insufficient_quota: quota exceeded',
    });
    const res = await runChangeDag('goal-quota', {
      repoRoot: dir,
      baseRef: 'main',
      mode: 'goal',
      concurrency: 1,
      executor: async () => { throw quotaErr; },
    });
    assert.equal(res.status, 'paused');
    assert.equal(res.pausedReason, 'harness_quota_exceeded:impl:opencode');
    assert.equal(res.state.tasks.T1.reason, 'harness_quota_exceeded:impl:opencode');

    const ledgerLines = fs.readFileSync(path.join(dir, '.sdd', 'changes', 'goal-quota', 'runner-events.jsonl'), 'utf8')
      .trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const pausedEvent = ledgerLines.find((e) => e.type === 'run.paused');
    assert.equal(pausedEvent?.payload?.reason, 'harness_quota_exceeded:impl:opencode');
    const blockedEvent = ledgerLines.find((e) => e.type === 'blocked');
    assert.equal(blockedEvent?.payload?.reason, 'harness_quota_exceeded:impl:opencode');
    assert.match(blockedEvent?.payload?.detail || '', /quota exceeded/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('invokeHarness classifies quota/rate-limit failures with stage metadata and ignores ordinary test text', async () => {
  assert.equal(isQuotaErrorText('AssertionError: rate limiting test failed at 429 response check'), false);
  assert.equal(isQuotaErrorText('APIError 429: Rate limit exceeded: quota'), true);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-quota-'));
  try {
    const quotaAdapter = {
      id: 'mock-quota',
      command: process.execPath,
      useStdin: false,
      buildArgs: () => [
        '-e',
        'console.log(JSON.stringify({type:"error", error:{type:"APIError", data:{statusCode:429, message:"Quota exceeded for this billing period"}}})); process.exit(1);',
      ],
    };
    await assert.rejects(
      () => invokeHarness({ harness: 'opencode', role: 'review', prompt: 'x', cwd: tmp, adapterOverride: quotaAdapter }),
      (err) => err?.code === 'HARNESS_QUOTA_EXCEEDED'
        && err.stage === 'review'
        && err.harness === 'mock-quota'
        && /review stage/.test(err.message)
        && /quota|rate limit/i.test(err.message)
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('harness executor caps cumulative agent budget, does not retry HARNESS_TIMEOUT with a fresh session, and returns timeout reason', async () => {
  const dir = setupTempRepo('goal-budget');
  const counter = path.join(dir, 'calls.txt');
  try {
    const adapter = {
      id: 'mock-budget',
      command: process.execPath,
      useStdin: true,
      supportsSessionResume: true,
      buildArgs: () => ['-e', [
        "const fs = require('node:fs');",
        "const { execFileSync } = require('node:child_process');",
        "let prompt = ''; process.stdin.on('data', (c) => prompt += c); process.stdin.on('end', () => {",
        "  if (prompt.includes('task T1 for') || prompt.includes('Task T1 ')) {",
        "    fs.writeFileSync('test/a.test.js', \"import test from 'node:test';\\nimport assert from 'node:assert/strict';\\nimport { a } from '../src/a.js';\\ntest('a', () => assert.equal(a, 2));\\n\");",
        "    execFileSync('git', ['add', 'test/a.test.js']); execFileSync('git', ['commit', '-m', 'test: red']);",
        "    fs.writeFileSync('src/a.js', 'export const a = 2;\\n');",
        "    execFileSync('git', ['add', 'src/a.js']); execFileSync('git', ['commit', '-m', 'feat: green']);",
        "    console.log(JSON.stringify({ sessionId: 'shared-sess', result: 'ok' }));",
        "    process.exit(0);",
        "  }",
        "  fs.appendFileSync('calls.txt', '1\\n');",
        "  setTimeout(() => {}, 5000);",
        "});",
      ].join(' ')],
    };
    const executor = createHarnessExecutor({
      harness: 'opencode',
      repoRoot: dir,
      slug: 'goal-budget',
      mode: 'goal',
      reuseSession: true,
      testCommandOverride: 'node --test test/a.test.js',
      adapterOverride: adapter,
    });
    const baseSha1 = gitExec(['rev-parse', 'HEAD'], dir);
    const first = await executor({
      task: { id: 'T1', title: 'Budget warmup', ac: ['AC1'], scope: ['src/a.js', 'test/a.test.js'] },
      worktreePath: dir,
      baseSha: baseSha1,
      baseRef: 'main',
      runId: 'budget-run',
      env: {},
    });
    assert.notEqual(first.blocked, true, JSON.stringify(first));
    assert.equal(first.sessionId, 'shared-sess');

    const baseSha2 = gitExec(['rev-parse', 'HEAD'], dir);
    const second = await executor({
      task: { id: 'T2', title: 'Budget hang', ac: ['AC1'], scope: ['src/a.js'] },
      worktreePath: dir,
      baseSha: baseSha2,
      baseRef: 'main',
      runId: 'budget-run',
      env: {},
      timeoutMs: 1500,
    });
    assert.equal(second.blocked, true);
    assert.equal(second.reason, 'timeout_1500ms');
    const callCount = fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').trim().split(/\r?\n/).filter(Boolean).length : 0;
    assert.equal(callCount, 1, 'HARNESS_TIMEOUT must not be retried with a fresh session');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runV2ApplyPipeline pauses with a review stage reason when the review harness reports quota', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-apply-review-quota-'));
  try {
    gitExec(['init', '-b', 'main'], dir);
    gitExec(['config', 'user.email', 'test@example.com'], dir);
    gitExec(['config', 'user.name', 'Test'], dir);
    const slug = 'review-quota-apply';
    fs.mkdirSync(path.join(dir, 'src', 'demo'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test', 'demo'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'openspec', 'changes', slug, 'specs', 'core'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }), 'utf8');
    fs.writeFileSync(path.join(dir, 'openspec', 'config.yaml'), 'schema: agentic-repo-change\ntest:\n  runner: "node --test"\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'demo', 'app.js'), 'export function ok() { return false; }\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'test', 'demo', 'base.test.js'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('base', () => assert.equal(1, 1));\n", 'utf8');
    const cdir = path.join(dir, 'openspec', 'changes', slug);
    fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'schema: agentic-repo-change\nlevel: L1\nstatus: ready_for_impl\n', 'utf8');
    fs.writeFileSync(path.join(cdir, 'proposal.md'), '# Proposal\n\n## Impact\n\n```yaml\npaths:\n  - src/demo/**\n  - test/demo/**\n```\n', 'utf8');
    fs.writeFileSync(path.join(cdir, 'specs', 'core', 'spec.md'), '## Purpose\nE2E apply review quota test.\n## ADDED Requirements\n### Requirement: App\nThe system SHALL work.\n#### Scenario: S\n- **GIVEN** a\n- **WHEN** b\n- **THEN** c\n- [ ] AC1: works (test: test/demo/app.test.js)\n## Test Strategy\nUnit\n', 'utf8');
    gitExec(['add', '-A'], dir);
    gitExec(['commit', '-m', 'seed change'], dir);
    const prep = ensureTasksYamlForApply(dir, slug);
    assert.equal(prep.ready, true);
    const execScript = `
const fs = require('fs'); const path = require('path'); const { execFileSync } = require('child_process');
const cwd = process.cwd();
const prompt = fs.readFileSync(0, 'utf8');
if (prompt.includes('independent code reviewer') || prompt.includes('verdict')) {
  console.log(JSON.stringify({type:'error', error:{type:'APIError', data:{statusCode:429, message:'Usage limit reached for quota'}}}));
  process.exit(1);
}
fs.mkdirSync(path.join(cwd, 'src', 'demo'), { recursive: true });
fs.mkdirSync(path.join(cwd, 'test', 'demo'), { recursive: true });
fs.writeFileSync(path.join(cwd, 'test', 'demo', 'app.test.js'), "import test from 'node:test';\\nimport assert from 'node:assert/strict';\\nimport { ok } from '../../src/demo/app.js';\\ntest('ac1', () => assert.equal(ok(), true));\\n");
execFileSync('git', ['add', '-A'], { cwd });
execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'test(T1): red'], { cwd });
fs.writeFileSync(path.join(cwd, 'src', 'demo', 'app.js'), 'export function ok() { return true; }\\n');
execFileSync('git', ['add', '-A'], { cwd });
execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'feat(T1): green'], { cwd });
console.log(JSON.stringify({ sessionId: 'impl-1', result: 'ok', text: 'done' }));
`;
    const adapter = {
      id: 'mock-apply-review-quota',
      command: process.execPath,
      useStdin: true,
      probeArgs: ['-e', 'console.log("fake-apply 2.0.0")'],
      buildArgs: () => ['-e', execScript],
      parseOutput: (stdout) => {
        const line = String(stdout).trim().split(/\r?\n/).pop();
        try { return { text: JSON.parse(line)?.result || 'ok', sessionId: JSON.parse(line)?.sessionId || null, json: JSON.parse(line) }; }
        catch { return { text: String(stdout), sessionId: null, json: null }; }
      },
    };
    const out = await runV2ApplyPipeline({
      changeId: slug,
      repoRoot: dir,
      slug,
      tasksYamlPath: prep.path,
      opts: { protectedBranch: 'main', runnerMode: 'goal', json: true },
      adapterOverride: adapter,
    });
    assert.equal(out.exitCode, 1);
    assert.equal(out.res.status, 'paused');
    assert.equal(out.res.pausedReason, 'harness_quota_exceeded:review:mock-apply-review-quota');
    assert.match(out.res.stageError || '', /review stage/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review fix loop preserves in-place WIP branch when aborted mid-fix and reports progress', async () => {
  const dir = setupTempRepo('goal-review-preserve');
  try {
    const reviewAdapter = {
      id: 'mock-review-changes',
      command: process.execPath,
      useStdin: false,
      buildArgs: () => ['-e', 'console.log(JSON.stringify({ sessionId: "rev-1", verdict: "REQUEST_CHANGES", result: "fix blockers" }));'],
    };
    const hangingImplAdapter = {
      id: 'mock-review-fix-hang',
      command: process.execPath,
      useStdin: false,
      buildArgs: () => ['-e', "require('fs').writeFileSync('src/fix.txt', 'wip-fix\\n'); setTimeout(() => {}, 30000);"],
    };
    const progress = [];
    const ac = new AbortController();
    const abortTimer = setTimeout(() => ac.abort(), 2000);
    try {
      await assert.rejects(
        () => runReviewFixLoop({
          implHarness: 'opencode',
          reviewHarness: 'agy',
          repoRoot: dir,
          slug: 'goal-review-preserve',
          runId: 'preserve-run',
          integrationBranch: 'main',
          baseRef: 'main',
          inPlace: true,
          signal: ac.signal,
          implAdapterOverride: hangingImplAdapter,
          reviewAdapterOverride: reviewAdapter,
          onProgress: (ev) => progress.push(ev),
        }),
        (err) => err?.code === 'ABORTED'
      );
    } finally {
      clearTimeout(abortTimer);
    }
    assert.ok(progress.some((e) => e.type === 'review_done' && e.verdict === 'REQUEST_CHANGES'));
    assert.ok(progress.some((e) => e.type === 'review_fix_start' && e.round === 1));
    const failedEv = progress.find((e) => e.type === 'review_fix_done' && e.ok === false);
    assert.ok(failedEv, 'review_fix_done failure event must be emitted');
    assert.equal(failedEv.preservedBranch, 'asdlc/task/goal-review-preserve/preserve-run/review-fix-1');
    const branches = gitExec(['branch', '--list', failedEv.preservedBranch], dir);
    assert.match(branches, /review-fix-1/);
    assert.equal(gitExec(['show', `${failedEv.preservedBranch}:src/fix.txt`], dir), 'wip-fix');
    assert.equal(gitExec(['branch', '--show-current'], dir), 'main');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runReviewFixLoop propagates review harness quota failures with review stage metadata', async () => {
  const dir = setupTempRepo('goal-review-quota');
  try {
    const quotaAdapter = {
      id: 'mock-review-quota',
      command: process.execPath,
      useStdin: false,
      buildArgs: () => [
        '-e',
        'console.log(JSON.stringify({type:"error", error:{type:"APIError", data:{statusCode:429, message:"Rate limit exceeded: quota"}}})); process.exit(1);',
      ],
    };
    const baseSha = gitExec(['rev-parse', 'HEAD'], dir);
    await assert.rejects(
      () => runReviewFixLoop({
        implHarness: 'opencode',
        reviewHarness: 'agy',
        repoRoot: dir,
        slug: 'goal-review-quota',
        runId: 'review-quota-run',
        integrationBranch: baseSha,
        baseRef: 'main',
        reviewAdapterOverride: quotaAdapter,
      }),
      (err) => err?.code === 'HARNESS_QUOTA_EXCEEDED' && err.stage === 'review' && err.harness === 'mock-review-quota'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
