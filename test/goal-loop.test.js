import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runChangeDag } from '../src/run/runner.js';
import { createHarnessExecutor, getHarnessAdapter } from '../src/run/harness.js';
import { runGoalSupervisorStep } from '../src/commands/apply.js';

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
