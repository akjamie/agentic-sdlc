import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import {
  HARNESS_LOCK_REL,
  getCliVersion,
  readHarnessLock,
  writeHarnessLock,
  buildHarnessLock,
  checkHarnessDrift,
  resolveHarnessTools,
  resolveHarnessTargetBranch,
} from '../src/lib/harness-lock.js';
import { updateRepo } from '../src/commands/update.js';
import { HARD_RULES } from '../src/assess/rules/builtin.js';

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function initRepo(defaultBranch = 'main') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-harness-test-'));
  git(['init', '-b', defaultBranch], dir);
  git(['config', 'user.email', 'test@example.com'], dir);
  git(['config', 'user.name', 'Test User'], dir);
  fs.mkdirSync(path.join(dir, 'openspec'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'openspec', 'config.yaml'), 'schema: agentic-repo-change\n');
  fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.github', 'workflows', 'ci.yml'), 'name: CI\n');
  fs.writeFileSync(
    path.join(dir, 'AGENTS.md'),
    [
      '<!-- asdlc:system-status -->',
      '## System status (from the knowledge graph)',
      'SENTINEL_GRAPH_STATUS_PRESERVE_ME',
      '',
    ].join('\n'),
  );
  git(['add', '.'], dir);
  git(['commit', '-m', 'init'], dir);
  return dir;
}

test('harness-lock: resolveHarnessTools does NOT enable github-copilot from .github/workflows alone', () => {
  const repo = initRepo();
  try {
    // Only .github/workflows exists — must NOT explode into 30+ Copilot files
    assert.deepEqual(resolveHarnessTools(repo), []);

    // Explicit --tools enables it
    assert.deepEqual(resolveHarnessTools(repo, { explicitTools: ['github-copilot'] }), ['github-copilot']);

    // Existing lockfile preserves declared tools
    assert.deepEqual(resolveHarnessTools(repo, { lock: { tools: ['antigravity', 'claude'] } }), ['antigravity', 'claude']);

    // Existing .github/prompts enables it
    fs.mkdirSync(path.join(repo, '.github', 'prompts'), { recursive: true });
    assert.ok(resolveHarnessTools(repo).includes('github-copilot'));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('harness-lock: resolveHarnessTargetBranch precedence (CLI > config > lock > default)', () => {
  const repo = initRepo('main');
  try {
    // 1. Default falls back to main
    let res = resolveHarnessTargetBranch(repo);
    assert.equal(res.resolved, true);
    assert.equal(res.branch, 'main');

    // 2. Lockfile targetBranch overrides default
    writeHarnessLock(repo, { lockVersion: 1, cliVersion: '2.0.0', tools: [], files: {}, targetBranch: 'develop' });
    res = resolveHarnessTargetBranch(repo);
    assert.equal(res.branch, 'develop');
    assert.equal(res.source, 'config');

    // 3. openspec/config.yaml targetBranch overrides lockfile
    fs.writeFileSync(path.join(repo, 'openspec', 'config.yaml'), 'schema: agentic-repo-change\ntargetBranch: v2\n');
    res = resolveHarnessTargetBranch(repo);
    assert.equal(res.branch, 'v2');
    assert.equal(res.source, 'config');

    // 4. Explicit CLI --target overrides everything
    res = resolveHarnessTargetBranch(repo, { cliTarget: 'release/3.x' });
    assert.equal(res.branch, 'release/3.x');
    assert.equal(res.source, 'cli --target');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('harness-lock: checkHarnessDrift detects missing, up-to-date, outdated, and modified', () => {
  const repo = initRepo();
  try {
    assert.equal(checkHarnessDrift(repo).status, 'missing');

    const skillDir = path.join(repo, '.agents', 'skills', 'asdlc-spec-review');
    fs.mkdirSync(skillDir, { recursive: true });
    const skillFile = path.join(skillDir, 'SKILL.md');
    fs.writeFileSync(skillFile, '# spec review v1\n');

    const ver = getCliVersion();
    const lock = buildHarnessLock(repo, ['antigravity'], { targetBranch: 'main', cliVersion: ver });
    writeHarnessLock(repo, lock);

    assert.equal(checkHarnessDrift(repo, { cliVersion: ver }).status, 'up-to-date');
    assert.equal(checkHarnessDrift(repo, { cliVersion: '9.9.9' }).status, 'outdated');

    fs.writeFileSync(skillFile, '# locally tampered\n');
    const mod = checkHarnessDrift(repo, { cliVersion: ver });
    assert.equal(mod.status, 'modified');
    assert.ok(mod.modifiedFiles.some((f) => f.endsWith('asdlc-spec-review/SKILL.md')));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('updateRepo: runs in isolated worktree without modifying active spec/* branch, preserves AGENTS.md status, and writes lockfile', async () => {
  const repo = initRepo('main');
  try {
    // Switch to an active spec branch
    git(['checkout', '-b', 'spec/my-feature'], repo);
    fs.writeFileSync(path.join(repo, 'feature-note.md'), '# WIP spec\n');
    git(['add', 'feature-note.md'], repo);
    git(['commit', '-m', 'spec: wip'], repo);
    const specHeadBefore = git(['rev-parse', 'HEAD'], repo);

    const exit = await updateRepo({
      repoRoot: repo,
      graph: false,
      pr: false,
      fetch: false,
      yes: true,
    });
    assert.equal(exit, 0);

    // 1. Active spec branch is COMPLETELY untouched
    assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], repo), 'spec/my-feature');
    assert.equal(git(['rev-parse', 'HEAD'], repo), specHeadBefore);
    assert.equal(git(['status', '--porcelain'], repo), '');
    assert.ok(!fs.existsSync(path.join(repo, HARNESS_LOCK_REL)));

    // 2. Dedicated harness update branch was created from main
    const ver = getCliVersion();
    const updateBranch = `chore/asdlc-update-v${ver}`;
    assert.equal(git(['rev-parse', '--verify', updateBranch], repo).length, 40);

    // 3. AGENTS.md system-status sentinel preserved on the update branch
    const agentsOnBranch = git(['show', `${updateBranch}:AGENTS.md`], repo);
    assert.match(agentsOnBranch, /SENTINEL_GRAPH_STATUS_PRESERVE_ME/);
    assert.match(agentsOnBranch, /<!-- asdlc:routing -->/);

    // 4. Lockfile written and conservative detection avoided .github/prompts explosion
    const lockRaw = git(['show', `${updateBranch}:${HARNESS_LOCK_REL}`], repo);
    const lock = JSON.parse(lockRaw);
    assert.equal(lock.cliVersion, ver);
    assert.equal(lock.targetBranch, 'main');
    assert.ok(!Object.keys(lock.files).some((f) => f.startsWith('.github/')));

    // 5. Commit parent is main, NOT spec/my-feature
    const mainSha = git(['rev-parse', 'main'], repo);
    const parentSha = git(['rev-parse', `${updateBranch}^`], repo);
    assert.equal(parentSha, mainSha);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('HARD_GOV_PLANE covers .github/skills, .agents/workflows, and .asdlc/harness.lock', () => {
  const gov = HARD_RULES.find((r) => r.id === 'HARD_GOV_PLANE');
  assert.ok(gov);
  for (const p of [
    '.github/skills/asdlc-spec-review/SKILL.md',
    '.agents/workflows/asdlc-apply.md',
    '.asdlc/harness.lock',
  ]) {
    assert.ok(gov.patterns.some((re) => re.test(p)), `expected HARD_GOV_PLANE to match ${p}`);
  }
});
