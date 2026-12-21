import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveTaskTestPlan } from '../src/run/test-plan.js';
import { runTrustedTestInWorktree } from '../src/run/testing.js';
import { runGoalSupervisorStep } from '../src/commands/apply.js';
import { createHarnessExecutor, invokeHarnessWithTransientRetry } from '../src/run/harness.js';
import { sddChangeDir } from '../src/lib/paths.js';
import { loadPolicyFromRef } from '../src/lib/policy.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initRepo(prefix) {
  const repo = tmpDir(prefix);
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
  return repo;
}

function writeFile(repo, rel, content) {
  const full = path.isAbsolute(rel) ? rel : path.join(repo, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function commitAll(repo, msg = 'init') {
  execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-qm', msg], { cwd: repo, stdio: 'ignore' });
}

test('resolveTaskTestPlan: workspace-scoped policy runner does not shadow a different workspace', () => {
  const repo = initRepo('asdlc-plan-mismatch-');
  try {
    writeFile(repo, 'package.json', JSON.stringify({ private: true, workspaces: ['packages/*'] }));
    writeFile(repo, '.sdd/policy.yaml', 'version: 1\ntest:\n  runner: npm run test:unit --workspace packages/rules\n  allow_unstructured: true\n');
    writeFile(repo, 'packages/rules/package.json', JSON.stringify({ name: '@demo/rules', scripts: { 'test:unit': 'node --test' } }));
    writeFile(repo, 'packages/bot/package.json', JSON.stringify({ name: '@demo/bot', scripts: { 'test:unit': 'node --test' } }));
    writeFile(repo, 'packages/bot/test/bot.test.js', '// test\n');
    commitAll(repo);

    const policy = loadPolicyFromRef(repo, 'main');
    const plan = resolveTaskTestPlan({
      repoRoot: repo,
      worktreePath: repo,
      baseRef: 'main',
      policy,
      changedTestFiles: ['packages/bot/test/bot.test.js'],
    });
    assert.equal(plan.source, 'workspace-auto');
    assert.equal(plan.steps.length, 1);
    assert.equal(plan.steps[0].cwd, 'packages/bot');
    assert.equal(plan.steps[0].workspace, 'packages/bot');
    assert.match(plan.steps[0].command, /^npm run test:unit -- test\/bot\.test\.js$/);
    assert.deepEqual(plan.uncoveredTestFiles, []);
    assert.equal(plan.coverageMismatch, null);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('resolveTaskTestPlan: groups changed test files across multiple workspaces into separate cwd steps', () => {
  const repo = initRepo('asdlc-plan-multi-');
  try {
    writeFile(repo, 'package.json', JSON.stringify({ private: true, workspaces: ['packages/*'] }));
    writeFile(repo, 'packages/a/package.json', JSON.stringify({ name: '@demo/a', scripts: { test: 'node --test' } }));
    writeFile(repo, 'packages/b/package.json', JSON.stringify({ name: '@demo/b', scripts: { test: 'node --test' } }));
    writeFile(repo, 'packages/a/test/a.test.js', '// a\n');
    writeFile(repo, 'packages/b/test/b.test.js', '// b\n');
    commitAll(repo);

    const plan = resolveTaskTestPlan({
      repoRoot: repo,
      worktreePath: repo,
      baseRef: 'main',
      policy: loadPolicyFromRef(repo, 'main'),
      changedTestFiles: ['packages/a/test/a.test.js', 'packages/b/test/b.test.js'],
    });
    assert.equal(plan.source, 'workspace-auto');
    assert.equal(plan.steps.length, 2);
    const a = plan.steps.find((s) => s.workspace === 'packages/a');
    const b = plan.steps.find((s) => s.workspace === 'packages/b');
    assert.ok(a && b);
    assert.equal(a.cwd, 'packages/a');
    assert.equal(b.cwd, 'packages/b');
    assert.match(a.command, /npm test -- test\/a\.test\.js/);
    assert.match(b.command, /npm test -- test\/b\.test\.js/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('resolveTaskTestPlan: explicit policy test.task_runner template isolates custom project conventions', () => {
  const repo = initRepo('asdlc-plan-template-');
  try {
    writeFile(repo, 'package.json', JSON.stringify({ private: true, workspaces: ['packages/*'] }));
    writeFile(repo, 'packages/bot/package.json', JSON.stringify({ name: '@demo/bot', scripts: { test: 'node --test' } }));
    writeFile(repo, 'packages/bot/test/bot.test.js', '// test\n');
    writeFile(repo, '.sdd/policy.yaml', [
      'version: 1',
      'test:',
      '  runner: npm run test:all',
      '  task_runner: "npm run test:all --workspace {workspace} -- {files}"',
      '  allow_unstructured: true',
      '',
    ].join('\n'));
    commitAll(repo);

    const plan = resolveTaskTestPlan({
      repoRoot: repo,
      worktreePath: repo,
      baseRef: 'main',
      policy: loadPolicyFromRef(repo, 'main'),
      changedTestFiles: ['packages/bot/test/bot.test.js'],
    });
    assert.equal(plan.source, 'policy-task-runner');
    assert.equal(plan.steps.length, 1);
    assert.equal(plan.steps[0].cwd, 'packages/bot');
    assert.equal(plan.steps[0].command, 'npm run test:all --workspace packages/bot -- test/bot.test.js');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('resolveTaskTestPlan: detects a trusted runner workspace scope mismatch when no workspace manifest can be auto-scoped', () => {
  const repo = initRepo('asdlc-plan-scope-');
  try {
    writeFile(repo, '.sdd/policy.yaml', 'version: 1\ntest:\n  runner: npm run test:unit --workspace packages/rules\n  allow_unstructured: true\n');
    writeFile(repo, 'packages/bot/test/bot.test.js', '// no package.json on purpose\n');
    commitAll(repo);

    const plan = resolveTaskTestPlan({
      repoRoot: repo,
      worktreePath: repo,
      baseRef: 'main',
      policy: loadPolicyFromRef(repo, 'main'),
      changedTestFiles: ['packages/bot/test/bot.test.js'],
    });
    assert.equal(plan.source, 'main:.sdd/policy.yaml');
    assert.ok(plan.coverageMismatch);
    assert.equal(plan.coverageMismatch.policyScope, 'packages/rules');
    assert.deepEqual(plan.coverageMismatch.files, ['packages/bot/test/bot.test.js']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('resolveTaskTestPlan: polyglot Go and Python test files map to module-scoped commands', () => {
  const repo = initRepo('asdlc-plan-polyglot-');
  try {
    writeFile(repo, 'go.mod', 'module demo\n\ngo 1.22\n');
    writeFile(repo, 'pkg/calc/calc_test.go', 'package calc\n');
    writeFile(repo, 'py/pyproject.toml', '[project]\nname="py"\n');
    writeFile(repo, 'py/tests/test_calc.py', 'def test_ok(): pass\n');
    commitAll(repo);

    const plan = resolveTaskTestPlan({
      repoRoot: repo,
      worktreePath: repo,
      baseRef: 'main',
      policy: loadPolicyFromRef(repo, 'main'),
      changedTestFiles: ['pkg/calc/calc_test.go', 'py/tests/test_calc.py'],
    });
    assert.equal(plan.source, 'workspace-auto');
    assert.equal(plan.steps.length, 2);
    const go = plan.steps.find((s) => s.kind === 'go');
    const py = plan.steps.find((s) => s.kind === 'pytest');
    assert.ok(go && py);
    assert.equal(go.command, 'go test ./pkg/calc');
    assert.equal(go.cwd, '');
    assert.equal(py.command, 'pytest tests/test_calc.py');
    assert.equal(py.cwd, 'py');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('runTrustedTestInWorktree: aggregates multi-step reports (one assertion failure is a valid Red)', async () => {
  const repo = initRepo('asdlc-plan-aggregate-');
  try {
    writeFile(repo, 'README.md', '# demo\n');
    commitAll(repo);
    const node = JSON.stringify(process.execPath);
    const nl = 'String.fromCharCode(10)';
    const passCmd = `${node} -e "console.log(['TAP version 13','ok 1 - pass'].join(${nl}))"`;
    const failCmd = `${node} -e "console.log(['TAP version 13','not ok 1 - expected 1 to equal 2'].join(${nl})); process.exit(1)"`;

    const red = await runTrustedTestInWorktree({
      repoRoot: repo,
      worktreePath: repo,
      baseRef: 'main',
      taskId: 'T1',
      runId: 'r1',
      steps: [
        { command: passCmd, cwd: '' },
        { command: failCmd, cwd: '' },
      ],
    });
    assert.equal(red.report.format, 'multi');
    assert.equal(red.report.passed, false);
    assert.equal(red.report.isValidRed, true);
    assert.equal(red.report.errorKind, 'assertion');

    const green = await runTrustedTestInWorktree({
      repoRoot: repo,
      worktreePath: repo,
      baseRef: 'main',
      taskId: 'T1',
      runId: 'r1',
      steps: [{ command: passCmd, cwd: '' }, { command: passCmd, cwd: '' }],
    });
    assert.equal(green.report.passed, true);
    assert.equal(green.report.isValidRed, false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Harness Executor: task-scoped plan succeeds when policy runner only covers a different workspace', async () => {
  const repo = initRepo('asdlc-plan-integration-');
  try {
    writeFile(repo, 'package.json', JSON.stringify({ private: true, workspaces: ['packages/*'] }));
    writeFile(repo, '.sdd/policy.yaml', 'version: 1\ntest:\n  runner: npm run test:unit --workspace packages/rules\n  allow_unstructured: true\n');
    writeFile(repo, 'packages/rules/package.json', JSON.stringify({ name: '@demo/rules', scripts: { 'test:unit': 'node --test' } }));
    writeFile(repo, 'packages/rules/test/rules.test.js', "import test from 'node:test'; import assert from 'node:assert/strict'; test('rules', () => assert.equal(1, 1));\n");
    writeFile(repo, 'packages/bot/package.json', JSON.stringify({ name: '@demo/bot', scripts: { 'test:unit': 'node --test' } }));
    writeFile(repo, 'packages/bot/src/bot.js', 'export const value = 1;\n');
    writeFile(repo, 'openspec/changes/bot-plan/proposal.md', '# Proposal\n\n## Impact\n\n```yaml\npaths:\n  - packages/bot/**\n```\n');
    writeFile(repo, 'openspec/changes/bot-plan/specs/core/spec.md', '## Purpose\nDemo.\n## ADDED Requirements\n### Requirement: Bot\nThe bot SHALL return 2.\n#### Scenario: S\n- **GIVEN** a\n- **WHEN** b\n- **THEN** c\n- [ ] AC1: returns 2 (test: packages/bot/test/bot.test.js)\n## Test Strategy\nUnit\n');
    writeFile(repo, 'openspec/changes/bot-plan/tasks.md', '- [ ] 1.1 [IMPL] Bot (AC1)\n');
    writeFile(repo, path.join(sddChangeDir(repo, 'bot-plan'), 'tasks.yaml'), 'version: 1\ntasks:\n  - id: T1\n    title: Bot\n    ac: [AC1]\n    scope: [packages/bot/**]\n');
    commitAll(repo);

    const adapter = {
      id: 'mock-plan-adapter',
      command: process.execPath,
      useStdin: true,
      buildArgs: () => ['-e', [
        "const fs = require('node:fs');",
        "const { execFileSync } = require('node:child_process');",
        "fs.mkdirSync('packages/bot/test', { recursive: true });",
        "fs.writeFileSync('packages/bot/test/bot.test.js', \"import test from 'node:test';\\nimport assert from 'node:assert/strict';\\nimport { value } from '../src/bot.js';\\ntest('returns 2', () => assert.equal(value, 2));\\n\");",
        "execFileSync('git', ['add', 'packages/bot/test/bot.test.js']);",
        "execFileSync('git', ['commit', '-m', 'test: red']);",
        "fs.writeFileSync('packages/bot/src/bot.js', 'export const value = 2;\\n');",
        "execFileSync('git', ['add', 'packages/bot/src/bot.js']);",
        "execFileSync('git', ['commit', '-m', 'feat: green']);",
        "console.log(JSON.stringify({ sessionId: 'plan-sess', result: 'ok' }));",
      ].join(' ')],
    };
    const executor = createHarnessExecutor({
      harness: 'opencode',
      repoRoot: repo,
      slug: 'bot-plan',
      mode: 'goal',
      adapterOverride: adapter,
    });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    const result = await executor({
      task: { id: 'T1', title: 'Bot', ac: ['AC1'], scope: ['packages/bot/**'] },
      worktreePath: repo,
      baseSha,
      baseRef: 'main',
      runId: 'plan-run',
      env: {},
    });
    assert.notEqual(result.blocked, true, JSON.stringify(result));
    assert.ok(result.redCommit);
    assert.ok(result.greenCommit);
    assert.ok(result.redReportDigest);
    assert.ok(result.reportDigest);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('invokeHarnessWithTransientRetry: retries transient stalls/transport failures with fresh session and archives logs', async () => {
  const dir = tmpDir('asdlc-transient-retry-');
  try {
    const logPath = path.join(dir, 'T1.log');
    const calls = [];
    const invoker = async (args) => {
      calls.push({ sessionId: args.sessionId, logPath: args.logPath });
      fs.writeFileSync(args.logPath, `attempt ${calls.length}\n`, 'utf8');
      if (calls.length < 4) {
        const err = new Error('Timed out waiting for WebSocket data');
        err.code = calls.length === 1 ? 'HARNESS_STALLED' : 'HARNESS_FAILED';
        err.transient = true;
        throw err;
      }
      return { sessionId: 'fresh-session', text: 'ok' };
    };
    const result = await invokeHarnessWithTransientRetry({
      args: { harness: 'opencode', prompt: 'x', cwd: dir, logPath, sessionId: 'stale-session' },
      maxRetries: 3,
      retryDelayMs: 1,
      invoker,
    });
    assert.equal(result.sessionId, 'fresh-session');
    assert.equal(calls.length, 4, 'initial attempt + 3 transient retries');
    assert.equal(calls[0].sessionId, 'stale-session');
    assert.equal(calls[1].sessionId, null, 'retry must use a fresh session');
    assert.ok(fs.existsSync(path.join(dir, 'T1.attempt-1.log')));
    assert.ok(fs.existsSync(path.join(dir, 'T1.attempt-2.log')));
    assert.ok(fs.existsSync(path.join(dir, 'T1.attempt-3.log')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runGoalSupervisorStep: passes a persistent supervisor log path and retries transient stalls', async () => {
  const repo = initRepo('asdlc-supervisor-retry-');
  try {
    writeFile(repo, 'src/helper.js', 'export const h = 0;\n');
    writeFile(repo, 'openspec/changes/sup/proposal.md', '# P\n\n## Impact\n\n```yaml\npaths:\n  - src/**\n```\n');
    writeFile(repo, 'openspec/changes/sup/specs/core/spec.md', '## Purpose\nD\n## ADDED Requirements\n### Requirement: D\nSHALL d.\n#### Scenario: S\n- **GIVEN** a\n- **WHEN** b\n- **THEN** c\n- [ ] AC1: ok (test: test/a.test.js)\n## Test Strategy\nUnit\n');
    writeFile(repo, 'openspec/changes/sup/tasks.md', '- [ ] 1.1 [IMPL] T1 (AC1)\n');
    writeFile(repo, path.join(sddChangeDir(repo, 'sup'), 'tasks.yaml'), 'version: 1\ntasks:\n  - id: T1\n    title: T1\n    ac: [AC1]\n    scope: [src/**]\n');
    writeFile(repo, '.sdd/policy.yaml', 'version: 1\ntest:\n  runner: node --test\n');
    commitAll(repo);

    let calls = 0;
    let seenLogPath = null;
    const res = await runGoalSupervisorStep({
      slug: 'sup',
      repoRoot: repo,
      baseBranch: 'main',
      runId: 'sup-run',
      integrationBranch: 'main',
      integrationWorktreePath: repo,
      hCfg: { harness: 'opencode', implModel: null },
      blockedTasks: [{ id: 'T1', reason: 'stalled_300000ms' }],
      transientRetries: 2,
      transientRetryDelayMs: 1,
      harnessInvoker: async ({ cwd, logPath }) => {
        calls += 1;
        seenLogPath = logPath;
        if (calls === 1) {
          const err = new Error('Harness stalled');
          err.code = 'HARNESS_STALLED';
          err.transient = true;
          throw err;
        }
        fs.writeFileSync(path.join(cwd, 'src', 'helper.js'), 'export const h = 1;\n', 'utf8');
        return { exitCode: 0 };
      },
      testRunner: async () => ({ report: { passed: true } }),
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(calls, 2);
    assert.match(seenLogPath, /goal-supervisor-r1\.log$/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Harness Executor: retries a transient stalled harness with a fresh session and succeeds', async () => {
  const repo = initRepo('asdlc-transient-exec-');
  try {
    writeFile(repo, 'src/a.js', 'export const a = 1;\n');
    writeFile(repo, 'openspec/changes/transient/proposal.md', '# P\n\n## Impact\n\n```yaml\npaths:\n  - src/**\n  - test/**\n```\n');
    writeFile(repo, 'openspec/changes/transient/specs/core/spec.md', '## Purpose\nD\n## ADDED Requirements\n### Requirement: D\nSHALL d.\n#### Scenario: S\n- **GIVEN** a\n- **WHEN** b\n- **THEN** c\n- [ ] AC1: ok (test: test/a.test.js)\n## Test Strategy\nUnit\n');
    writeFile(repo, 'openspec/changes/transient/tasks.md', '- [ ] 1.1 [IMPL] T1 (AC1)\n');
    writeFile(repo, path.join(sddChangeDir(repo, 'transient'), 'tasks.yaml'), 'version: 1\ntasks:\n  - id: T1\n    title: T1\n    ac: [AC1]\n    scope: [src/**, test/**]\n');
    writeFile(repo, '.sdd/policy.yaml', 'version: 1\ntest:\n  runner: node --test\n  allow_unstructured: true\n');
    commitAll(repo);

    const marker = path.join(repo, '.stall-once');
    const adapter = {
      id: 'mock-stall-once',
      command: process.execPath,
      useStdin: true,
      buildArgs: () => ['-e', [
        "const fs = require('node:fs');",
        "const { execFileSync } = require('node:child_process');",
        `if (!fs.existsSync(${JSON.stringify(marker)})) { fs.writeFileSync(${JSON.stringify(marker)}, '1'); setTimeout(() => {}, 5000); }`,
        "else {",
        "  fs.mkdirSync('test', { recursive: true });",
        "  fs.writeFileSync('test/a.test.js', \"import test from 'node:test';\\nimport assert from 'node:assert/strict';\\nimport { a } from '../src/a.js';\\ntest('a', () => assert.equal(a, 2));\\n\");",
        "  execFileSync('git', ['add', 'test/a.test.js']); execFileSync('git', ['commit', '-m', 'test: red']);",
        "  fs.writeFileSync('src/a.js', 'export const a = 2;\\n');",
        "  execFileSync('git', ['add', 'src/a.js']); execFileSync('git', ['commit', '-m', 'feat: green']);",
        "  console.log(JSON.stringify({ sessionId: 'fresh-session', result: 'ok' }));",
        "}",
      ].join(' ')],
    };
    const executor = createHarnessExecutor({
      harness: 'opencode',
      repoRoot: repo,
      slug: 'transient',
      mode: 'goal',
      stallTimeoutMs: 800,
      transientRetries: 2,
      transientRetryDelayMs: 1,
      adapterOverride: adapter,
    });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    const result = await executor({
      task: { id: 'T1', title: 'T1', ac: ['AC1'], scope: ['src/**', 'test/**'] },
      worktreePath: repo,
      baseSha,
      baseRef: 'main',
      runId: 'transient-run',
      env: {},
    });
    assert.notEqual(result.blocked, true, JSON.stringify(result));
    assert.equal(result.sessionId, 'fresh-session');
    assert.ok(fs.existsSync(path.join(sddChangeDir(repo, 'transient'), 'runs', 'transient-run', 'T1.attempt-1.log')));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
