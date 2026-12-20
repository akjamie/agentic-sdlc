import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runChangeDag } from '../src/run/runner.js';
import { createHarnessExecutor } from '../src/run/harness.js';
import { resolveTrustedTestCommand } from '../src/run/testing.js';
import { sddChangeDir } from '../src/lib/paths.js';

function gitExec(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function setupRepo(slug, tasksYaml) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-int-dedupe-'));
  const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-int-dedupe-art-'));
  gitExec(['init', '-b', 'main'], repo);
  gitExec(['config', 'user.email', 'test@example.com'], repo);
  gitExec(['config', 'user.name', 'Test'], repo);

  const runnerScript = path.join(artifacts, 'trusted-runner.cjs');
  const runLog = path.join(artifacts, 'trusted-runs.log');
  const failMarker = path.join(artifacts, 'fail-final.marker');
  fs.writeFileSync(runnerScript, [
    "const fs = require('fs');",
    'const logPath = process.argv[2];',
    'const failMarker = process.argv[3];',
    "let prior = 0;",
    "try { prior = fs.readFileSync(logPath, 'utf8').split('\\n').filter(Boolean).length; } catch {}",
    "fs.appendFileSync(logPath, 'run\\n');",
    "if (failMarker && fs.existsSync(failMarker) && prior >= 1) {",
    "  process.stdout.write('TAP version 13\\nnot ok 1 - injected final integration failure\\n');",
    '  process.exit(1);',
    '}',
    "process.stdout.write('TAP version 13\\nok 1 - pass\\n');",
    '',
  ].join('\n'), 'utf8');

  const trustedCommand = `${JSON.stringify(process.execPath)} ${JSON.stringify(runnerScript)} ${JSON.stringify(runLog)} ${JSON.stringify(failMarker)}`;

  fs.mkdirSync(path.join(repo, 'src', 'a'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src', 'b'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'openspec', 'changes', slug, 'specs', 'cap'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.sdd', 'changes', slug), { recursive: true });
  fs.writeFileSync(path.join(repo, '.gitignore'), '.asdlc/\n.sdd/**/runs/\n.sdd/**/runner-events.jsonl\n.sdd/**/dag-state.json\n', 'utf8');
  fs.writeFileSync(path.join(repo, '.sdd', 'policy.yaml'), `version: 1\ntest:\n  runner: ${JSON.stringify(trustedCommand)}\n  allow_unstructured: true\n`, 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'a', 'one.js'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'b', 'two.js'), 'export const b = 2;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'test', 'keep.test.js'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('keep', () => assert.equal(1, 1));\n", 'utf8');
  fs.writeFileSync(path.join(repo, 'openspec', 'changes', slug, 'proposal.md'), [
    `# Change: ${slug}`,
    '',
    '## Impact',
    '```yaml',
    'paths:',
    '  - src/a/**',
    '  - src/b/**',
    '  - test/keep.test.js',
    '```',
    '',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(repo, 'openspec', 'changes', slug, 'specs', 'cap', 'spec.md'), [
    '## ADDED Requirements',
    '### Requirement: R1',
    '#### Scenario: S1',
    '- [ ] AC1: works (test: test/keep.test.js)',
    '',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(sddChangeDir(repo, slug), 'tasks.yaml'), tasksYaml, 'utf8');

  gitExec(['add', '-A'], repo);
  gitExec(['commit', '-m', 'chore: init'], repo);
  return { repo, artifacts, runLog, failMarker, trustedCommand };
}

function mockTaskAdapter(artifacts) {
  const counterPath = path.join(artifacts, 'task-counter.txt');
  const script = [
    "const fs = require('fs');",
    "const path = require('path');",
    "const { execFileSync } = require('child_process');",
    `const counterPath = ${JSON.stringify(counterPath)};`,
    "const n = Number((() => { try { return fs.readFileSync(counterPath, 'utf8'); } catch { return '0'; } })()) + 1;",
    'fs.writeFileSync(counterPath, String(n));',
    "const rel = n === 1 ? 'src/a/one.js' : 'src/b/two.js';",
    "fs.mkdirSync(path.dirname(rel), { recursive: true });",
    "fs.writeFileSync(rel, 'export const value = ' + n + ';\\n');",
    "execFileSync('git', ['add', rel]);",
    "execFileSync('git', ['commit', '-m', 'feat: mock task ' + n]);",
    "console.log(JSON.stringify({ sessionId: 'mock-' + n }));",
  ].join('\n');
  return {
    id: 'mock-opencode',
    command: process.execPath,
    useStdin: true,
    buildArgs: () => ['-e', script],
  };
}

function readRunCount(logPath) {
  if (!fs.existsSync(logPath)) return 0;
  return fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).length;
}

function readEvents(repo, slug) {
  const p = path.join(repo, '.sdd', 'changes', slug, 'runner-events.jsonl');
  return fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

test('integration dedupe: serial tasks reuse the verified green tree and run final integration once', async () => {
  const slug = 'serial-dedupe';
  const tasksYaml = [
    'version: 1',
    'tasks:',
    '  - id: T1',
    '    title: Task 1',
    '    ac: [AC1]',
    '    scope: [src/a/**]',
    '  - id: T2',
    '    title: Task 2',
    '    dependsOn: [T1]',
    '    ac: [AC1]',
    '    scope: [src/b/**]',
    '',
  ].join('\n');
  const { repo, artifacts, runLog } = setupRepo(slug, tasksYaml);
  try {
    const res = await runChangeDag(slug, {
      repoRoot: repo,
      baseRef: 'main',
      concurrency: 1,
      integrationTestEvery: 1,
      executor: createHarnessExecutor({
        harness: 'opencode',
        repoRoot: repo,
        slug,
        adapterOverride: mockTaskAdapter(artifacts),
      }),
    });
    assert.equal(res.status, 'completed', JSON.stringify({ reason: res.pausedReason, state: res.state }));
    // Two task green trusted tests + one final integration test (no per-task duplicate).
    assert.equal(readRunCount(runLog), 3);
    const merged = readEvents(repo, slug).filter((e) => e.type === 'merged' && /^T\d+$/.test(String(e.taskId)));
    assert.equal(merged.length, 2);
    assert.equal(merged.every((e) => e.payload?.integration === 'reused_verified_task_tree'), true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(artifacts, { recursive: true, force: true });
  }
});

test('integration dedupe: concurrent merges that change the tree still run post-merge integration', async () => {
  const slug = 'concurrent-int';
  const tasksYaml = [
    'version: 1',
    'tasks:',
    '  - id: T1',
    '    title: Task 1',
    '    ac: [AC1]',
    '    scope: [src/a/**]',
    '  - id: T2',
    '    title: Task 2',
    '    ac: [AC1]',
    '    scope: [src/b/**]',
    '',
  ].join('\n');
  const { repo, artifacts, runLog } = setupRepo(slug, tasksYaml);
  try {
    const commandHash = resolveTrustedTestCommand(repo, { baseRef: 'main' }).commandHash;
    const arrivedDir = path.join(artifacts, 'arrived');
    fs.mkdirSync(arrivedDir, { recursive: true });
    const executor = async ({ task, worktreePath }) => {
      const rel = task.id === 'T1' ? 'src/a/one.js' : 'src/b/two.js';
      fs.writeFileSync(path.join(worktreePath, rel), `export const ${task.id} = true;\n`, 'utf8');
      gitExec(['add', rel], worktreePath);
      gitExec(['commit', '-m', `feat: ${task.id}`], worktreePath);
      const sha = gitExec(['rev-parse', 'HEAD'], worktreePath);
      fs.writeFileSync(path.join(arrivedDir, task.id), 'ready', 'utf8');
      const deadline = Date.now() + 5000;
      while (fs.readdirSync(arrivedDir).length < 2) {
        if (Date.now() > deadline) throw new Error('barrier timeout');
        await new Promise((r) => setTimeout(r, 10));
      }
      return {
        redCommit: sha,
        greenCommit: sha,
        reportDigest: `sha256:${task.id}`,
        testCmdHash: commandHash,
      };
    };
    const res = await runChangeDag(slug, {
      repoRoot: repo,
      baseRef: 'main',
      concurrency: 2,
      integrationTestEvery: 1,
      executor,
    });
    assert.equal(res.status, 'completed', JSON.stringify({ reason: res.pausedReason, state: res.state }));
    assert.equal(readRunCount(runLog), 1, 'only the merge whose tree differs from its task tree must run integration');
    const merged = readEvents(repo, slug).filter((e) => e.type === 'merged' && /^T\d+$/.test(String(e.taskId)));
    assert.equal(merged.length, 2);
    assert.equal(merged.filter((e) => e.payload?.integration === 'reused_verified_task_tree').length, 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(artifacts, { recursive: true, force: true });
  }
});

test('integration dedupe: final integration failure pauses and resume recovers on the same tree', async () => {
  const slug = 'final-fail';
  const tasksYaml = [
    'version: 1',
    'tasks:',
    '  - id: T1',
    '    title: Task 1',
    '    ac: [AC1]',
    '    scope: [src/a/**]',
    '',
  ].join('\n');
  const { repo, artifacts, runLog, failMarker } = setupRepo(slug, tasksYaml);
  try {
    fs.writeFileSync(failMarker, 'fail', 'utf8');
    const res1 = await runChangeDag(slug, {
      repoRoot: repo,
      baseRef: 'main',
      concurrency: 1,
      integrationTestEvery: 1,
      executor: createHarnessExecutor({
        harness: 'opencode',
        repoRoot: repo,
        slug,
        adapterOverride: mockTaskAdapter(artifacts),
      }),
    });
    assert.equal(res1.status, 'paused');
    assert.equal(res1.pausedReason, 'final_integration_test_failed');
    assert.equal(readRunCount(runLog), 2, 'task green test + failed final integration');

    fs.rmSync(failMarker, { force: true });
    let reExecuted = false;
    const res2 = await runChangeDag(slug, {
      repoRoot: repo,
      baseRef: 'main',
      concurrency: 1,
      integrationTestEvery: 1,
      executor: async () => {
        reExecuted = true;
        return {};
      },
    });
    assert.equal(reExecuted, false);
    assert.equal(res2.status, 'completed');
    assert.equal(readRunCount(runLog), 3, 'resume retries final integration once');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(artifacts, { recursive: true, force: true });
  }
});
