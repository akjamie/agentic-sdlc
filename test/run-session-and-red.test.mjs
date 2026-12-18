import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseStructuredTestReport, isWorktreeClean, getDirtyWorktreePaths, resolveTrustedTestCommand } from '../src/run/testing.js';
import { checkWorktreeScope } from '../src/run/worktree.js';
import { runChangeDag } from '../src/run/runner.js';
import { sddChangeDir } from '../src/lib/paths.js';
import { parseJsonOutput, getHarnessAdapter } from '../src/run/harness.js';
import { resolveRunnerMode } from '../src/lib/config.js';
import { isRetryableBlockReason, humanizeReason } from '../src/lib/tui.js';
import { spawnSupervised } from '../src/run/process.js';
import { ensureOriginRemote } from '../src/commands/pr.js';
import { resolveIntegrationBaseRef } from '../src/run/runner.js';

test('parseTestReport treats ENOENT inside failing node-spec/TAP assertion as valid TDD red', () => {
  const specOut = [
    '✖ package.json exists (1.2ms)',
    '  Error: ENOENT: no such file or directory, open \'package.json\'',
    'ℹ tests 1',
    'ℹ pass 0',
    'ℹ fail 1',
  ].join('\n');
  const specReport = parseStructuredTestReport(specOut, '', 1);
  assert.equal(specReport.isValidRed, true);
  assert.equal(specReport.errorKind, 'assertion');

  const tapOut = [
    'TAP version 13',
    'not ok 1 - package.json exists',
    '  ---',
    '  error: ENOENT: no such file or directory',
    '  ...',
    '1..1',
  ].join('\n');
  const tapReport = parseStructuredTestReport(tapOut, '', 1);
  assert.equal(tapReport.isValidRed, true);
  assert.equal(tapReport.errorKind, 'assertion');

  const unstructured = parseStructuredTestReport('', 'spawn opencode ENOENT', 1);
  assert.equal(unstructured.isValidRed, false);
  assert.equal(unstructured.errorKind, 'compile_or_env');

  const missingTargetModule = parseStructuredTestReport(
    '✖ test/skeleton-rules.test.mjs (1.0ms)\n  Error [ERR_MODULE_NOT_FOUND]: Cannot find module \'../scripts/lib/skeleton-rules.mjs\'\nℹ tests 1\nℹ pass 0\nℹ fail 1',
    '',
    1
  );
  assert.equal(missingTargetModule.isValidRed, true);
  assert.equal(missingTargetModule.errorKind, 'assertion');

  const vitestMissingImport = parseStructuredTestReport(
    'FAIL  packages/rules/test/deal.test.ts\nError: Failed to resolve import "../src/index.js" from "packages/rules/test/deal.test.ts".',
    '',
    1,
    { allowUnstructured: true }
  );
  assert.equal(vitestMissingImport.isValidRed, true);
  assert.equal(vitestMissingImport.errorKind, 'assertion');
});

test('parseJsonOutput extracts sessionID and adapters pass sessionId only for non-review role', () => {
  const ndjson = '{"type":"step_start","sessionID":"ses_abc123"}\n{"type":"text","text":"done"}';
  const parsed = parseJsonOutput(ndjson);
  assert.equal(parsed.sessionId, 'ses_abc123');

  const oc = getHarnessAdapter('opencode');
  assert.deepEqual(
    oc.buildArgs({ model: 'm1', role: 'impl', allowAutoApprove: true, sessionId: 'ses_abc123' }),
    ['run', '--standalone', '--auto', '--format', 'json', '--session', 'ses_abc123', '--model', 'm1']
  );
  assert.deepEqual(
    oc.buildArgs({ model: 'm1', role: 'review', allowAutoApprove: true, sessionId: 'ses_abc123' }),
    ['run', '--standalone', '--format', 'json', '--model', 'm1']
  );

  const cl = getHarnessAdapter('claude');
  assert.deepEqual(
    cl.buildArgs({ model: 'm1', role: 'impl', allowAutoApprove: true, sessionId: 'ses_abc123' }),
    ['-p', '--output-format', 'json', '--dangerously-skip-permissions', '--resume', 'ses_abc123', '--model', 'm1']
  );
  assert.deepEqual(
    cl.buildArgs({ model: 'm1', role: 'review', allowAutoApprove: true, sessionId: 'ses_abc123' }),
    ['-p', '--output-format', 'json', '--model', 'm1']
  );
});

test('resolveRunnerMode respects goal mode independently of governance risk/confidence', () => {
  assert.equal(
    resolveRunnerMode({
      cliMode: 'goal',
      riskLevel: 'L3',
      confidence: 'low',
      mandatoryHumanReview: true,
    }),
    'goal'
  );
  assert.equal(
    resolveRunnerMode({
      globalConfig: { runner: { mode: 'goal' } },
      riskLevel: 'L2',
      confidence: 'low',
    }),
    'goal'
  );
  assert.equal(isRetryableBlockReason('harness_produced_no_commits'), true);
  assert.match(humanizeReason('harness_produced_no_commits'), /no new commits/);
});

test('agy adapter uses --input-format text and spawnSupervised handles early stdin close', async () => {
  const agy = getHarnessAdapter('agy');
  assert.deepEqual(
    agy.buildArgs({ model: 'gemini-4-hydrogen', role: 'review' }),
    ['--input-format', 'text', '--output-format', 'json', '--new-project', '--mode', 'plan', '--model', 'gemini-4-hydrogen']
  );

  const res = await spawnSupervised(process.execPath, ['-e', 'process.exit(1)'], {
    input: 'x'.repeat(256 * 1024),
    timeoutMs: 5000,
    shell: false,
  });
  assert.equal(res.exitCode, 1);
});

test('ensureOriginRemote uses git.org when provided and personal account otherwise', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-origin-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmp, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmp, 'README.md'), '# demo\n');
    execFileSync('git', ['add', '-A'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'init'], { cwd: tmp, stdio: 'ignore' });

    const calls = [];
    const mockExec = (cmd, args) => {
      calls.push([cmd, ...args]);
    };
    const rOrg = ensureOriginRemote(tmp, { targetBranch: 'main', cliOrg: 'my-org', execFn: mockExec });
    assert.equal(rOrg.targetSlug, `my-org/${path.basename(tmp)}`);
    assert.equal(calls[0][0], 'gh');
    assert.equal(calls[0][3], `my-org/${path.basename(tmp)}`);

    const callsPersonal = [];
    const rPersonal = ensureOriginRemote(tmp, {
      targetBranch: 'main',
      cliOrg: null,
      execFn: (cmd, args) => callsPersonal.push([cmd, ...args]),
    });
    assert.equal(rPersonal.targetSlug, path.basename(tmp));
    assert.equal(callsPersonal[0][3], path.basename(tmp));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveIntegrationBaseRef ignores 0-ahead candidate branches and prefers commits ahead of baseRef', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-int-base-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmp, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmp, 'README.md'), '# init\n');
    execFileSync('git', ['add', '-A'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'init'], { cwd: tmp, stdio: 'ignore' });

    // Create a stale 0-ahead integration branch on main
    execFileSync('git', ['branch', 'asdlc/int/demo/run-empty', 'main'], { cwd: tmp, stdio: 'ignore' });

    // Advance HEAD on a feature branch ahead of main
    execFileSync('git', ['checkout', '-b', 'spec/demo'], { cwd: tmp, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmp, 'spec.md'), '# spec\n');
    execFileSync('git', ['add', '-A'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'add spec'], { cwd: tmp, stdio: 'ignore' });

    // 0-ahead candidate branch must NOT shadow HEAD when HEAD is ahead of main
    const resZeroCandidate = resolveIntegrationBaseRef(tmp, {
      baseRef: 'main',
      existingEvents: [{ payload: { integrationBranch: 'asdlc/int/demo/run-empty' } }],
    });
    assert.equal(resZeroCandidate, 'HEAD');

    // A candidate branch that actually has commits ahead of main IS preferred over HEAD
    execFileSync('git', ['branch', 'asdlc/int/demo/run-real', 'HEAD'], { cwd: tmp, stdio: 'ignore' });
    const resRealCandidate = resolveIntegrationBaseRef(tmp, {
      baseRef: 'main',
      state: { run: { integrationBranch: 'asdlc/int/demo/run-real' } },
      existingEvents: [{ payload: { integrationBranch: 'asdlc/int/demo/run-empty' } }],
    });
    assert.equal(resRealCandidate, 'asdlc/int/demo/run-real');

    // When neither candidate nor HEAD is ahead of main, falls back to baseRef
    execFileSync('git', ['checkout', 'main'], { cwd: tmp, stdio: 'ignore' });
    const resBase = resolveIntegrationBaseRef(tmp, {
      baseRef: 'main',
      existingEvents: [{ payload: { integrationBranch: 'asdlc/int/demo/run-empty' } }],
    });
    assert.equal(resBase, 'main');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('isWorktreeClean ignores untracked node_modules but flags untracked source files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-clean-wt-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmp, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmp, 'README.md'), '# init\n');
    execFileSync('git', ['add', '-A'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'init'], { cwd: tmp, stdio: 'ignore' });

    fs.mkdirSync(path.join(tmp, 'packages', 'rules', 'node_modules', 'vitest'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'packages', 'rules', 'node_modules', 'vitest', 'index.js'), '');
    fs.mkdirSync(path.join(tmp, 'packages', 'rules', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'packages', 'rules', 'dist', 'index.js'), '');
    fs.writeFileSync(path.join(tmp, 'packages', 'rules', 'tsconfig.tsbuildinfo'), '{}');
    assert.equal(isWorktreeClean(tmp), true);
    assert.deepEqual(getDirtyWorktreePaths(tmp), []);

    fs.mkdirSync(path.join(tmp, 'packages', 'rules', 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'packages', 'rules', 'src', 'index.ts'), 'export {};\n');
    assert.equal(isWorktreeClean(tmp), false);
    assert.deepEqual(getDirtyWorktreePaths(tmp), ['packages/rules/src/index.ts']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveTrustedTestCommand detects Gradle, Maven, and npm test scripts on greenfield repos', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-polyglot-test-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmp, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmp, 'README.md'), '# init\n');
    execFileSync('git', ['add', '-A'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'init'], { cwd: tmp, stdio: 'ignore' });

    const gradleWt = path.join(tmp, 'wt-gradle');
    fs.mkdirSync(gradleWt, { recursive: true });
    fs.writeFileSync(path.join(gradleWt, 'build.gradle.kts'), '');
    assert.equal(resolveTrustedTestCommand(tmp, { baseRef: 'main', worktreePath: gradleWt }).command, 'gradle test');

    const mavenWt = path.join(tmp, 'wt-maven');
    fs.mkdirSync(mavenWt, { recursive: true });
    fs.writeFileSync(path.join(mavenWt, 'pom.xml'), '<project/>');
    assert.equal(resolveTrustedTestCommand(tmp, { baseRef: 'main', worktreePath: mavenWt }).command, 'mvn test');

    const npmWt = path.join(tmp, 'wt-npm');
    fs.mkdirSync(npmWt, { recursive: true });
    fs.writeFileSync(path.join(npmWt, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }));
    assert.equal(resolveTrustedTestCommand(tmp, { baseRef: 'main', worktreePath: npmWt }).command, 'npm test');

    const vitestWt = path.join(tmp, 'wt-vitest');
    fs.mkdirSync(path.join(vitestWt, 'packages', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(vitestWt, 'packages', 'rules', 'vitest.config.ts'), '');
    assert.equal(resolveTrustedTestCommand(tmp, { baseRef: 'main', worktreePath: vitestWt }).command, 'npx --no-install vitest run');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('checkWorktreeScope ignores untracked node_modules and dist artifacts', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-scope-wt-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmp, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmp, 'README.md'), '# init\n');
    execFileSync('git', ['add', '-A'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'init'], { cwd: tmp, stdio: 'ignore' });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmp, encoding: 'utf8' }).trim();

    fs.mkdirSync(path.join(tmp, 'node_modules', '.bin'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'node_modules', '.bin', 'esbuild'), '');
    fs.mkdirSync(path.join(tmp, 'packages', 'rules', 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'packages', 'rules', 'src', 'index.ts'), 'export {};\n');

    const res = checkWorktreeScope(tmp, baseSha, ['packages/rules/**']);
    assert.equal(res.ok, true);
    assert.deepEqual(res.violations, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runChangeDag with inPlace=true executes directly in repoRoot without .asdlc/worktrees', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-inplace-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 't@e.com'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'T'], { cwd: tmp, stdio: 'ignore' });
    fs.mkdirSync(path.join(tmp, 'src', 'demo'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'openspec', 'changes', 'ip-demo', 'specs', 'core'), { recursive: true });
    fs.mkdirSync(sddChangeDir(tmp, 'ip-demo'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'openspec', 'changes', 'ip-demo', 'proposal.md'), '# P\n## Impact\n```yaml\npaths:\n  - src/demo/**\n```\n');
    fs.writeFileSync(path.join(tmp, 'openspec', 'changes', 'ip-demo', 'specs', 'core', 'spec.md'), '## Purpose\nDemo\n## ADDED Requirements\n### Requirement: Demo\nSHALL work.\n#### Scenario: S\n- **GIVEN** a\n- **WHEN** b\n- **THEN** c\n- [ ] AC1: ok (test: src/demo/a.test.js)\n## Test Strategy\nUnit\n');
    fs.writeFileSync(path.join(sddChangeDir(tmp, 'ip-demo'), 'tasks.yaml'), 'version: 1\ntasks:\n  - id: T1\n    title: Impl\n    ac: [AC1]\n    scope: [src/demo/**]\n');
    execFileSync('git', ['add', '-A'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: tmp, stdio: 'ignore' });

    const res = await runChangeDag('ip-demo', {
      repoRoot: tmp,
      baseRef: 'main',
      concurrency: 1,
      inPlace: true,
      executor: async ({ worktreePath }) => {
        assert.equal(path.resolve(worktreePath), path.resolve(tmp));
        fs.writeFileSync(path.join(worktreePath, 'src', 'demo', 'hello.js'), 'export const hi = 1;\n');
        execFileSync('git', ['add', '-A'], { cwd: worktreePath, stdio: 'ignore' });
        execFileSync('git', ['commit', '-qm', 'feat: hello'], { cwd: worktreePath, stdio: 'ignore' });
        return { greenCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath, encoding: 'utf8' }).trim() };
      },
    });
    assert.equal(res.status, 'completed');
    assert.equal(fs.existsSync(path.join(tmp, 'src', 'demo', 'hello.js')), true);
    assert.equal(fs.existsSync(path.join(tmp, '.asdlc', 'worktrees')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
