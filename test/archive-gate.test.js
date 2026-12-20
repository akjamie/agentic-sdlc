import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  archiveMergedChanges,
  findMergedUnarchivedChanges,
} from '../src/commands/archive.js';
import { newChange } from '../src/commands/new.js';

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeRepo(prefix) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  git(['init', '-q', '-b', 'main'], repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
  git(['add', 'README.md'], repo);
  git(['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'init'], repo);
  return repo;
}

function addChange(repo, slug, { checked = true } = {}) {
  const cdir = path.join(repo, 'openspec', 'changes', slug);
  fs.mkdirSync(path.join(cdir, 'specs', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'schema: agentic-repo-change\n');
  fs.writeFileSync(path.join(cdir, 'proposal.md'), `# Proposal: ${slug}\n`);
  fs.writeFileSync(path.join(cdir, 'specs', 'demo', 'spec.md'), '# Spec\n');
  if (checked !== null) {
    fs.writeFileSync(path.join(cdir, 'tasks.md'), checked
      ? '- [x] 1.1 done (AC1) verify: node --test\n'
      : '- [ ] 1.1 todo (AC1) verify: node --test\n');
  }
  return cdir;
}

test('archive gate: merged complete changes archive+commit; unmerged/unchecked stay active', () => {
  const repo = makeRepo('asdlc-archive-gate-');
  try {
    const done = addChange(repo, 'done-change', { checked: true });
    const unchecked = addChange(repo, 'unchecked-change', { checked: false });
    const noTasks = addChange(repo, 'inflight-change', { checked: null });
    git(['add', '-A'], repo);
    git(['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'merge done only'], repo);

    assert.deepEqual(findMergedUnarchivedChanges(repo, { targetBranch: 'main' }), ['done-change']);

    const code = archiveMergedChanges({ repoRoot: repo, targetBranch: 'main', openspec: false, graph: false });
    assert.equal(code, 0);
    assert.equal(fs.existsSync(done), false);
    assert.ok(fs.existsSync(path.join(repo, 'openspec', 'specs', 'demo', 'spec.md')));
    assert.ok(fs.existsSync(unchecked), 'unchecked change must stay active');
    assert.ok(fs.existsSync(noTasks), 'in-flight change without tasks.md must stay active');
    assert.equal(git(['status', '--porcelain', '--', 'openspec'], repo), '', 'archive must commit its openspec output');
    assert.match(git(['log', '-1', '--format=%s'], repo), /archive (?:merged changes \()?done-change/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('new preflight: pending merged archive blocks new unless --archive-merged; unmerged change is ignored', () => {
  const repo = makeRepo('asdlc-new-archive-gate-');
  try {
    addChange(repo, 'merged-done', { checked: true });
    const openChange = addChange(repo, 'open-pr-change', { checked: true }); // untracked on main: not merged
    git(['add', '-A', 'openspec/changes/merged-done'], repo);
    git(['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'merge only merged-done'], repo);
    assert.ok(fs.existsSync(openChange));

    assert.throws(
      () => newChange('next feature', { repoRoot: repo, openspec: false, env: {} }),
      (err) => err?.code === 'PENDING_ARCHIVE' && /merged-done/.test(err.message) && !/open-pr-change/.test(err.message),
    );

    const slug = newChange('next feature', {
      repoRoot: repo,
      openspec: false,
      archiveMerged: true,
      env: {},
    });
    assert.equal(slug, 'next-feature');
    assert.ok(fs.existsSync(openChange), 'unmerged open PR change must remain active');
    assert.equal(fs.existsSync(path.join(repo, 'openspec', 'changes', 'merged-done')), false);
    assert.equal(fs.existsSync(path.join(repo, 'openspec', 'changes', slug)), true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
