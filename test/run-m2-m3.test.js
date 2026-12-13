import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  resolveTrustedTestCommand,
  parseStructuredTestReport,
  checkGreenNoTestEdits,
  runTrustedTestInWorktree,
} from '../src/run/testing.js';
import { runChangeDag } from '../src/run/runner.js';
import { runReviewFixLoop, createHarnessExecutor } from '../src/run/harness.js';
import { syncNativeTasksMdCheckboxes } from '../src/run/tasks-schema.js';
import { sddChangeDir } from '../src/lib/paths.js';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeRepo(prefix) {
  const repo = makeTmpDir(prefix);
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });

  fs.mkdirSync(path.join(repo, 'src', 'm2'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'test', 'm2'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'openspec', 'changes', 'm2-demo', 'specs', 'm2'), { recursive: true });
  fs.mkdirSync(sddChangeDir(repo, 'm2-demo'), { recursive: true });

  const tapCmd = `${JSON.stringify(process.execPath)} -e "console.log('TAP version 13\\nok 1 - pass')"`;
  fs.writeFileSync(path.join(repo, 'openspec', 'config.yaml'), `schema: agentic-repo-change\ntest:\n  runner: ${JSON.stringify(tapCmd)}\n`, 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'm2', 'app.js'), 'export const v = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'test', 'm2', 'app.test.js'), '// test\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'openspec', 'changes', 'm2-demo', 'proposal.md'), '# P\n## Impact\n```yaml\npaths:\n  - src/m2/**\n  - test/m2/**\n```\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'openspec', 'changes', 'm2-demo', 'specs', 'm2', 'spec.md'), '## Purpose\nM2\n## ADDED Requirements\n### Requirement: M2\nSHALL work.\n#### Scenario: S\n- **GIVEN** a\n- **WHEN** b\n- **THEN** c\n- [ ] AC1: works (test: test/m2/app.test.js)\n## Test Strategy\nUnit\n', 'utf8');
  fs.writeFileSync(path.join(sddChangeDir(repo, 'm2-demo'), 'tasks.yaml'), 'version: 1\ntasks:\n  - id: T1\n    title: Impl m2\n    ac: [AC1]\n    scope: [src/m2/**, test/m2/**]\n', 'utf8');

  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
  return repo;
}

test('M2 Trusted Test Command: reads from baseRef and ignores tampered workspace config', () => {
  const repo = makeRepo('asdlc-m2-cmd-');
  try {
    // Tamper workspace openspec/config.yaml without committing to main
    fs.writeFileSync(path.join(repo, 'openspec', 'config.yaml'), 'test:\n  runner: echo HACKED\n', 'utf8');
    const resolved = resolveTrustedTestCommand(repo, { baseRef: 'main' });
    assert.match(resolved.command, /TAP version 13/);
    assert.match(resolved.commandHash, /^sha256:/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('M2 Structured Test Reports: distinguishes assertion Red from compile/env errors across TAP, JUnit, and JSON', () => {
  const tapRed = parseStructuredTestReport('TAP version 13\nnot ok 1 - expected 1 to equal 2\n', '', 1);
  assert.equal(tapRed.format, 'tap');
  assert.equal(tapRed.passed, false);
  assert.equal(tapRed.isValidRed, true);
  assert.equal(tapRed.errorKind, 'assertion');

  const tapCompile = parseStructuredTestReport('TAP version 13\nnot ok 1 - bad.test.js\n  ---\n  error: |-\n    SyntaxError: Unexpected token\n  ...\n', '', 1);
  assert.equal(tapCompile.isValidRed, false);
  assert.equal(tapCompile.errorKind, 'compile_or_env');

  const junitRed = parseStructuredTestReport('<testsuite tests="3" failures="1" errors="0"></testsuite>', '', 1);
  assert.equal(junitRed.format, 'junit');
  assert.equal(junitRed.isValidRed, true);

  const junitErr = parseStructuredTestReport('<testsuite tests="3" failures="0" errors="1"></testsuite>', '', 1);
  assert.equal(junitErr.isValidRed, false);
  assert.equal(junitErr.errorKind, 'compile_or_env');

  const jsonPass = parseStructuredTestReport(JSON.stringify({ numTotalTests: 2, numFailedTests: 0 }), '', 0);
  assert.equal(jsonPass.format, 'json');
  assert.equal(jsonPass.passed, true);

  // Major 1a: Passing TAP with 'ENOENT' in title or 'Cannot find module' on stderr must remain passed=true
  const tapPassWithWords = parseStructuredTestReport('TAP version 13\nok 1 - handles ENOENT gracefully\n', 'Cannot find module notice', 0);
  assert.equal(tapPassWithWords.passed, true);

  // Major 1b: Missing structured report on exit 0 is rejected by default
  const unstructuredPass = parseStructuredTestReport('all good', '', 0);
  assert.equal(unstructuredPass.passed, false);
  assert.equal(unstructuredPass.errorKind, 'missing_structured_report');

  // R4: Node 24 spec reporter output is parsed natively
  const specPass = parseStructuredTestReport('✔ test one (1ms)\nℹ tests 1\nℹ pass 1\nℹ fail 0\n', '', 0);
  assert.equal(specPass.format, 'node-spec');
  assert.equal(specPass.passed, true);
  const specRed = parseStructuredTestReport('✖ test one (1ms)\nℹ tests 1\nℹ pass 0\nℹ fail 1\n', '', 1);
  assert.equal(specRed.format, 'node-spec');
  assert.equal(specRed.isValidRed, true);

  // Major 6: Bidirectional checkbox sync unchecks requeued/pending tasks
  const syncedUnchecked = syncNativeTasksMdCheckboxes(
    '- [x] 1.1 [IMPL] Task T1 (AC1)\n',
    { tasks: [{ id: 'T1', ac: ['AC1'] }] },
    { tasks: { T1: { status: 'pending' } } }
  );
  assert.equal(syncedUnchecked, '- [ ] 1.1 [IMPL] Task T1 (AC1)\n');
});

test('M2 Red/Green Boundary & Integration Test: blocks Green that edits test files and runs K-task integration test', async () => {
  const repo = makeRepo('asdlc-m2-green-');
  try {
    // 1. Green modifying a test file after redCommit must be blocked
    const resBad = await runChangeDag('m2-demo', {
      repoRoot: repo,
      concurrency: 1,
      executor: async ({ worktreePath }) => {
        fs.writeFileSync(path.join(worktreePath, 'test', 'm2', 'app.test.js'), '// red\n', 'utf8');
        execFileSync('git', ['add', 'test/m2/app.test.js'], { cwd: worktreePath, stdio: 'ignore' });
        execFileSync('git', ['commit', '-m', 'test: red'], { cwd: worktreePath, stdio: 'ignore' });
        const redCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath, encoding: 'utf8' }).trim();

        fs.writeFileSync(path.join(worktreePath, 'src', 'm2', 'app.js'), 'export const v = 2;\n', 'utf8');
        fs.writeFileSync(path.join(worktreePath, 'test', 'm2', 'app.test.js'), '// green cheated\n', 'utf8');
        execFileSync('git', ['add', '.'], { cwd: worktreePath, stdio: 'ignore' });
        execFileSync('git', ['commit', '-m', 'feat: green'], { cwd: worktreePath, stdio: 'ignore' });
        const greenCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath, encoding: 'utf8' }).trim();

        return { redCommit, greenCommit };
      },
    });
    assert.equal(resBad.status, 'blocked');
    assert.match(resBad.state.tasks.T1.reason, /green_modified_test_files/);

    // 2. Valid Red -> Green + integrationTestEvery: 1 passes
    const repo2 = makeRepo('asdlc-m2-int-');
    try {
      const resOk = await runChangeDag('m2-demo', {
        repoRoot: repo2,
        concurrency: 1,
        integrationTestEvery: 1,
        executor: async ({ worktreePath }) => {
          fs.writeFileSync(path.join(worktreePath, 'test', 'm2', 'app.test.js'), '// red\n', 'utf8');
          execFileSync('git', ['add', 'test/m2/app.test.js'], { cwd: worktreePath, stdio: 'ignore' });
          execFileSync('git', ['commit', '-m', 'test: red'], { cwd: worktreePath, stdio: 'ignore' });
          const redCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath, encoding: 'utf8' }).trim();

          fs.writeFileSync(path.join(worktreePath, 'src', 'm2', 'app.js'), 'export const v = 2;\n', 'utf8');
          execFileSync('git', ['add', 'src/m2/app.js'], { cwd: worktreePath, stdio: 'ignore' });
          execFileSync('git', ['commit', '-m', 'feat: green'], { cwd: worktreePath, stdio: 'ignore' });
          const greenCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath, encoding: 'utf8' }).trim();

          const testRun = await runTrustedTestInWorktree({
            repoRoot: repo2,
            worktreePath,
            baseRef: 'main',
            taskId: 'T1',
            runId: 'r-test',
          });
          assert.equal(testRun.report.passed, true);
          return { redCommit, greenCommit, reportDigest: testRun.report.reportDigest };
        },
      });
      assert.equal(resOk.status, 'completed');
    } finally {
      fs.rmSync(repo2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('M3 Review Fix Loop: converges within 2 fix rounds and blocks when unresolved after 2 rounds', async () => {
  const repo = makeRepo('asdlc-m3-loop-');
  try {
    execFileSync('git', ['branch', 'int-branch', 'main'], { cwd: repo, stdio: 'ignore' });

    let reviewCalls = 0;
    const convergingReview = {
      id: 'mock-rev',
      command: process.execPath,
      useStdin: true,
      buildArgs: () => {
        reviewCalls += 1;
        const verdict = reviewCalls === 1 ? 'REQUEST_CHANGES' : 'APPROVE';
        return ['-e', `console.log(JSON.stringify({ sessionId: "rev-${reviewCalls}", verdict: "${verdict}" }))`];
      },
    };
    const fixAdapter = {
      id: 'mock-fix',
      command: process.execPath,
      useStdin: true,
      buildArgs: () => [
        '-e',
        `const fs = require('fs'); const { execFileSync } = require('child_process');
         fs.writeFileSync('src/m2/app.js', 'export const v = ' + Date.now() + ';\\n');
         execFileSync('git', ['add', 'src/m2/app.js']);
         execFileSync('git', ['commit', '-m', 'fix: address review']);`,
      ],
    };

    const res1 = await runReviewFixLoop({
      implHarness: 'opencode',
      reviewHarness: 'agy',
      repoRoot: repo,
      slug: 'm2-demo',
      runId: 'r-conv',
      integrationBranch: 'int-branch',
      baseRef: 'main',
      tasksDoc: { tasks: [{ id: 'T1', scope: ['src/m2/**', 'test/m2/**'] }] },
      implAdapterOverride: fixAdapter,
      reviewAdapterOverride: convergingReview,
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.rounds, 1);

    // Always REQUEST_CHANGES -> blocks after 2 rounds (fresh repo so headSha is unreviewed)
    const repo2 = makeRepo('asdlc-m3-block-');
    try {
      execFileSync('git', ['branch', 'int-branch', 'main'], { cwd: repo2, stdio: 'ignore' });
      const alwaysReject = {
        id: 'mock-rev-reject',
        command: process.execPath,
        useStdin: true,
        buildArgs: () => ['-e', 'console.log(JSON.stringify({ verdict: "REQUEST_CHANGES" }))'],
      };
      const res2 = await runReviewFixLoop({
        implHarness: 'opencode',
        reviewHarness: 'agy',
        repoRoot: repo2,
        slug: 'm2-demo',
        runId: 'r-block',
        integrationBranch: 'int-branch',
        baseRef: 'main',
        tasksDoc: { tasks: [{ id: 'T1', scope: ['src/m2/**', 'test/m2/**'] }] },
        implAdapterOverride: fixAdapter,
        reviewAdapterOverride: alwaysReject,
      });
      assert.equal(res2.ok, false);
      assert.equal(res2.rounds, 2);
      assert.equal(res2.reason, 'review_not_converged_after_2_rounds');
    } finally {
      fs.rmSync(repo2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('M2 Integration Recovery (R3): integration failure reverts merge, pauses, and resumes cleanly', async () => {
  const repo = makeRepo('asdlc-r3-int-');
  try {
    const failingIntCmd = `${JSON.stringify(process.execPath)} -e "console.log('TAP version 13\\nnot ok 1 - int fail'); process.exit(1)"`;
    const res1 = await runChangeDag('m2-demo', {
      repoRoot: repo,
      concurrency: 1,
      integrationTestEvery: 1,
      testCommandOverride: failingIntCmd,
      executor: async ({ worktreePath }) => {
        fs.writeFileSync(path.join(worktreePath, 'src', 'm2', 'app.js'), 'export const v = 10;\n', 'utf8');
        execFileSync('git', ['add', 'src/m2/app.js'], { cwd: worktreePath, stdio: 'ignore' });
        execFileSync('git', ['commit', '-m', 'feat: T1'], { cwd: worktreePath, stdio: 'ignore' });
        return { greenCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath, encoding: 'utf8' }).trim() };
      },
    });
    assert.equal(res1.status, 'paused');
    assert.equal(res1.state.tasks.T1.status, 'interrupted');

    // Resume with passing integration test -> requeues T1 and completes
    const passingIntCmd = `${JSON.stringify(process.execPath)} -e "console.log('TAP version 13\\nok 1 - int pass')"`;
    const res2 = await runChangeDag('m2-demo', {
      repoRoot: repo,
      concurrency: 1,
      integrationTestEvery: 1,
      testCommandOverride: passingIntCmd,
      executor: async ({ worktreePath }) => {
        fs.writeFileSync(path.join(worktreePath, 'src', 'm2', 'app.js'), 'export const v = 11;\n', 'utf8');
        execFileSync('git', ['add', 'src/m2/app.js'], { cwd: worktreePath, stdio: 'ignore' });
        execFileSync('git', ['commit', '-m', 'feat: T1 fixed'], { cwd: worktreePath, stdio: 'ignore' });
        return { greenCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath, encoding: 'utf8' }).trim() };
      },
    });
    assert.equal(res2.status, 'completed');
    assert.equal(res2.state.tasks.T1.status, 'done');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Non-blocking Polish: real node:test syntax error rejected as Red, requireRedCommit enforced, and maxIterations caps integration retries', async () => {
  // 1. Real node --test subprocess with SyntaxError (both spec and tap reporters)
  const tmpSyntax = makeTmpDir('asdlc-syntax-red-');
  try {
    const brokenTest = path.join(tmpSyntax, 'broken.test.js');
    fs.writeFileSync(brokenTest, 'const x = ;\n', 'utf8');

    const cleanEnv = { ...process.env };
    delete cleanEnv.NODE_TEST_CONTEXT;

    const specRes = spawnSync(process.execPath, ['--test', brokenTest], { encoding: 'utf8', env: cleanEnv });
    const specParsed = parseStructuredTestReport(specRes.stdout, specRes.stderr, specRes.status ?? 1);
    assert.equal(specParsed.isValidRed, false, 'spec reporter SyntaxError must NOT pass as valid Red');
    assert.equal(specParsed.errorKind, 'compile_or_env');

    const tapRes = spawnSync(process.execPath, ['--test', '--test-reporter=tap', brokenTest], { encoding: 'utf8', env: cleanEnv });
    const tapParsed = parseStructuredTestReport(tapRes.stdout, tapRes.stderr, tapRes.status ?? 1);
    assert.equal(tapParsed.isValidRed, false, 'TAP reporter SyntaxError must NOT pass as valid Red');
    assert.equal(tapParsed.errorKind, 'compile_or_env');
  } finally {
    fs.rmSync(tmpSyntax, { recursive: true, force: true });
  }

  // 2. Policy requireRedCommit=true blocks single-commit task
  const repoRed = makeRepo('asdlc-req-red-');
  try {
    const singleCommitAdapter = {
      id: 'mock-single',
      command: process.execPath,
      useStdin: true,
      buildArgs: () => [
        '-e',
        `const fs = require('fs'); const { execFileSync } = require('child_process');
         fs.writeFileSync('src/m2/app.js', 'export const v = 2;\\n');
         execFileSync('git', ['add', 'src/m2/app.js']);
         execFileSync('git', ['commit', '-m', 'feat: single commit']);`,
      ],
    };
    const resSingle = await runChangeDag('m2-demo', {
      repoRoot: repoRed,
      concurrency: 1,
      executor: createHarnessExecutor({
        harness: 'opencode',
        repoRoot: repoRed,
        slug: 'm2-demo',
        requireRedCommit: true,
        adapterOverride: singleCommitAdapter,
      }),
    });
    assert.equal(resSingle.status, 'blocked');
    assert.match(resSingle.state.tasks.T1.reason, /missing_red_commit/);
  } finally {
    fs.rmSync(repoRed, { recursive: true, force: true });
  }

  // 3. maxIterations=1 caps integration-test retries across runs
  const repoCap = makeRepo('asdlc-int-cap-');
  try {
    const failingIntCmd = `${JSON.stringify(process.execPath)} -e "console.log('TAP version 13\\nnot ok 1 - fail'); process.exit(1)"`;
    const r1 = await runChangeDag('m2-demo', {
      repoRoot: repoCap,
      concurrency: 1,
      maxIterations: 1,
      integrationTestEvery: 1,
      testCommandOverride: failingIntCmd,
      executor: async ({ worktreePath }) => {
        fs.writeFileSync(path.join(worktreePath, 'src', 'm2', 'app.js'), 'export const v = 50;\n', 'utf8');
        execFileSync('git', ['add', 'src/m2/app.js'], { cwd: worktreePath, stdio: 'ignore' });
        execFileSync('git', ['commit', '-m', 'feat: T1'], { cwd: worktreePath, stdio: 'ignore' });
        return { greenCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath, encoding: 'utf8' }).trim() };
      },
    });
    assert.equal(r1.status, 'paused');

    let reExecuted = false;
    const r2 = await runChangeDag('m2-demo', {
      repoRoot: repoCap,
      concurrency: 1,
      maxIterations: 1,
      integrationTestEvery: 1,
      testCommandOverride: failingIntCmd,
      executor: async () => {
        reExecuted = true;
        return {};
      },
    });
    assert.equal(reExecuted, false, 'T1 must not re-run once maxIterations=1 is exhausted');
    assert.equal(r2.status, 'blocked');
    assert.match(r2.state.tasks.T1.reason, /max_iterations_exhausted:1/);
  } finally {
    fs.rmSync(repoCap, { recursive: true, force: true });
  }
});
