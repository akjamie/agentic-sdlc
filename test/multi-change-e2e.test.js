import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeChildScript, runChild } from './fixtures/e2e-child.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNNER_URL = pathToFileURL(path.join(PROJECT_ROOT, 'src', 'run', 'runner.js')).href;

function writeChange(dir, slug, module) {
  const cdir = path.join(dir, 'openspec', 'changes', slug);
  fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
  fs.writeFileSync(path.join(cdir, 'explore.md'), `# Explore\n\nExplored ${module}.\n`, 'utf8');
  fs.writeFileSync(path.join(cdir, 'proposal.md'), `# Proposal: ${slug}\n\n## Impact\n\`\`\`yaml\npaths:\n  - src/${module}/**\n  - test/${module}/**\n\`\`\`\n`, 'utf8');
  fs.writeFileSync(path.join(cdir, 'specs', 'core', 'spec.md'), `## Purpose
Multi-change fixture for ${module}.

## ADDED Requirements
### Requirement: ${module} module
The system SHALL update ${module}.

#### Scenario: ${module} update
- **GIVEN** ${module} exists
- **WHEN** the task runs
- **THEN** ${module} is updated

- [ ] AC1: ${module} task 1 (test: test/${module}/core.test.js)
- [ ] AC2: ${module} task 2 (test: test/${module}/core.test.js)

## Test Strategy
Unit.
`, 'utf8');
  const prefix = module.toUpperCase();
  fs.writeFileSync(path.join(cdir, 'tasks.yaml'), `version: 1
tasks:
  - id: ${prefix}1
    title: Update ${module} part 1
    ac: [AC1]
    scope: [src/${module}/**]
  - id: ${prefix}2
    title: Update ${module} part 2
    dependsOn: [${prefix}1]
    ac: [AC2]
    scope: [src/${module}/**]
`, 'utf8');
}

function makeTmpRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'e2e@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'E2E'], { cwd: dir, stdio: 'ignore' });
  fs.mkdirSync(path.join(dir, 'src', 'a'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'b'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'openspec'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'openspec', 'config.yaml'), 'schema: agentic-repo-change\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'a', 'index.js'), 'export const a = 0;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'b', 'index.js'), 'export const b = 0;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'test', 'core.test.js'), '// placeholder\n', 'utf8');
  writeChange(dir, 'mc-a', 'a');
  writeChange(dir, 'mc-b', 'b');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: multi-change fixture'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function readLog(logFile) {
  if (!fs.existsSync(logFile)) return [];
  return fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

test('§11 multi-change E2E: two Changes run concurrently in separate processes through shared worker slots without checkout interference', async () => {
  const repo = makeTmpRepo('asdlc-multi-change-');
  const logFile = path.join(repo, 'e2e-tasks.jsonl');
  const mainHeadBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

  try {
    const startedAt = Date.now();
    const childScript = writeChildScript();
    const spawnOpts = { childScript, runnerUrl: RUNNER_URL, repoRoot: repo, logFile };
    await Promise.all([
      runChild({ ...spawnOpts, slug: 'mc-a' }),
      runChild({ ...spawnOpts, slug: 'mc-b' }),
    ]);
    const wallMs = Date.now() - startedAt;

    const entries = readLog(logFile);
    const done = entries.filter((e) => e.event === 'done');
    assert.equal(done.length, 2, 'both child runs must report completion');
    assert.deepEqual(done.map((d) => d.status), ['completed', 'completed']);
    assert.deepEqual(done.map((d) => d.slug).sort(), ['mc-a', 'mc-b']);

    // Shared worker slot (capacity 1 across the whole repo): task windows from different
    // Changes must never overlap in time, while each Change still finishes all of its tasks.
    const taskWindows = entries
      .filter((e) => e.event === 'task')
      .sort((x, y) => x.start - y.start);
    assert.equal(taskWindows.length, 4);
    for (let i = 1; i < taskWindows.length; i += 1) {
      const prev = taskWindows[i - 1];
      const cur = taskWindows[i];
      assert.ok(
        cur.start >= prev.end - 5,
        `worker slot violated: ${cur.slug}/${cur.taskId} started at ${cur.start} before ${prev.slug}/${prev.taskId} finished at ${prev.end}`,
      );
    }
    assert.ok(new Set(taskWindows.map((w) => w.pid)).size === 2, 'each Change must run in its own process');
    // Serialized across the shared slot, so total wall time is at least the sum of the dwell times.
    assert.ok(wallMs >= 250 * 4, `expected serialized execution across the shared slot, got wallMs=${wallMs}`);

    // No checkout interference: the user's main checkout is untouched...
    const mainHeadAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    assert.equal(mainHeadAfter, mainHeadBefore);
    const currentBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    assert.equal(currentBranch, 'main');

    // ...each Change owns its integration branch with its own merge commits...
    const branches = execFileSync('git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads/asdlc'], { cwd: repo, encoding: 'utf8' });
    assert.equal(done.length, 2);
    for (const d of done) {
      assert.ok(d.integrationBranch, 'run must report an integration branch');
      assert.match(branches, new RegExp(d.integrationBranch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      const log = execFileSync('git', ['log', '--oneline', d.integrationBranch], { cwd: repo, encoding: 'utf8' });
      assert.match(log, new RegExp(`asdlc: merge task ${d.slug === 'mc-a' ? 'A1' : 'B1'}`));
      assert.match(log, new RegExp(`asdlc: merge task ${d.slug === 'mc-a' ? 'A2' : 'B2'}`));
    }
    const integrationTips = done.map((d) => execFileSync('git', ['rev-parse', d.integrationBranch], { cwd: repo, encoding: 'utf8' }).trim());
    assert.notEqual(integrationTips[0], integrationTips[1], 'each Change must integrate onto its own branch');

    // ...and no task worktrees are left registered behind.
    const worktrees = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' })
      .split(/\r?\n/)
      .filter((l) => l.startsWith('worktree '));
    assert.equal(worktrees.length, 1, `expected only the main worktree to remain, got:\n${worktrees.join('\n')}`);

    // Ledgers stay per-Change (no cross-contamination of task state).
    for (const slug of ['mc-a', 'mc-b']) {
      const ledger = fs.readFileSync(path.join(repo, '.sdd', 'changes', slug, 'runner-events.jsonl'), 'utf8');
      const other = slug === 'mc-a' ? 'mc-b' : 'mc-a';
      assert.equal(ledger.includes(other), false, `${slug} ledger must not reference ${other}`);
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});


