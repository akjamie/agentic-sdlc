import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  archiveMergedChanges,
  findMergedUnarchivedChanges,
  findReviewReadyChanges,
  formatReviewReadyReminders,
  isArchiveAllowlistOnly,
  publishArchivePr,
  resolveArchiveTargetBranch,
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

test('new preflight: merged complete changes auto-archive+commit by default; --no-archive-merged blocks; unmerged stays active', () => {
  const repo = makeRepo('asdlc-new-archive-gate-');
  try {
    addChange(repo, 'merged-done', { checked: true });
    const openChange = addChange(repo, 'open-pr-change', { checked: true }); // untracked on main: not merged
    git(['add', '-A', 'openspec/changes/merged-done'], repo);
    git(['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'merge only merged-done'], repo);
    assert.ok(fs.existsSync(openChange));

    // Explicit opt-out keeps the fail-closed archive gate.
    assert.throws(
      () => newChange('blocked next feature', {
        repoRoot: repo,
        openspec: false,
        archiveMerged: false,
        graph: false,
        env: {},
      }),
      (err) => err?.code === 'PENDING_ARCHIVE' && /merged-done/.test(err.message) && !/open-pr-change/.test(err.message),
    );

    // Default behavior: deterministic housekeeping runs automatically and is auditable.
    const slug = newChange('next feature', {
      repoRoot: repo,
      openspec: false,
      graph: false,
      env: {},
    });
    assert.equal(slug, 'next-feature');
    assert.ok(fs.existsSync(openChange), 'unmerged open PR change must remain active');
    assert.equal(fs.existsSync(path.join(repo, 'openspec', 'changes', 'merged-done')), false);
    assert.equal(fs.existsSync(path.join(repo, 'openspec', 'changes', slug)), true);
    assert.match(git(['log', '-1', '--format=%s'], repo), /archive (?:merged changes \()?merged-done/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('review-ready reminders: open non-draft PR reported; draft skipped; closed marked; unverified fallback', () => {
  const repo = makeRepo('asdlc-review-ready-');
  try {
    const open = addChange(repo, 'open-ready', { checked: true });
    fs.appendFileSync(path.join(open, '.openspec.yaml'), 'prUrl: "https://github.com/acme/demo/pull/11"\n');
    const draft = addChange(repo, 'draft-change', { checked: true });
    fs.appendFileSync(path.join(draft, '.openspec.yaml'), 'prUrl: "https://github.com/acme/demo/pull/12"\n');
    const closed = addChange(repo, 'closed-change', { checked: true });
    fs.appendFileSync(path.join(closed, '.openspec.yaml'), 'prUrl: "https://github.com/acme/demo/pull/13"\n');
    const unverified = addChange(repo, 'unverified-change', { checked: true });
    fs.appendFileSync(path.join(unverified, '.openspec.yaml'), 'prUrl: "https://github.com/acme/demo/pull/14"\n');
    const inProgress = addChange(repo, 'in-progress', { checked: false });
    git(['add', '-A'], repo);
    git(['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'active changes'], repo);

    const states = {
      'https://github.com/acme/demo/pull/11': { state: 'OPEN', isDraft: false, number: 11, url: 'https://github.com/acme/demo/pull/11' },
      'https://github.com/acme/demo/pull/12': { state: 'OPEN', isDraft: true, number: 12, url: 'https://github.com/acme/demo/pull/12' },
      'https://github.com/acme/demo/pull/13': { state: 'CLOSED', isDraft: false, number: 13, url: 'https://github.com/acme/demo/pull/13' },
    };
    const reminders = findReviewReadyChanges(repo, {
      targetBranch: 'origin/does-not-exist',
      fetchPrState: ({ prUrl }) => states[prUrl] || { state: 'unverified' },
    });
    assert.deepEqual(reminders.map((r) => `${r.slug}:${r.state}`), [
      'closed-change:closed',
      'open-ready:open',
      'unverified-change:unverified',
    ]);
    assert.ok(!reminders.some((r) => r.slug === 'draft-change'));
    assert.ok(!reminders.some((r) => r.slug === 'in-progress'));
    const text = formatReviewReadyReminders(reminders, { targetRef: 'origin/main' });
    assert.match(text, /Awaiting review\/merge \(3, auto-archives after merge into origin\/main\):/);
    assert.match(text, /open-ready\s+PR #11/);
    assert.match(text, /closed-change\s+PR #13.*closed unmerged/);
    assert.match(text, /unverified-change.*state unverified/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('new preflight: unmerged ready-for-review PR prints reminder only and does not block or archive', () => {
  const repo = makeRepo('asdlc-new-review-reminder-');
  try {
    const cdir = addChange(repo, 'open-pr-change', { checked: true });
    fs.appendFileSync(path.join(cdir, '.openspec.yaml'), 'targetBranch: "main"\nlastPrType: "impl"\nprUrl: "https://github.com/acme/demo/pull/77"\n');
    git(['add', '-A'], repo);
    git(['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'tracked but unmerged change'], repo);
    // Simulate a repo where origin/main does not contain this change yet: the
    // local commit is on main but we point the archive target at an older ref.
    const baseSha = git(['rev-list', '--max-parents=0', 'HEAD'], repo);
    const slug = newChange('next feature', {
      repoRoot: repo,
      openspec: false,
      graph: false,
      archiveTargetRef: baseSha,
      fetchArchive: false,
      fetchPrState: () => ({ state: 'OPEN', isDraft: false, number: 77, url: 'https://github.com/acme/demo/pull/77' }),
      env: {},
    });
    assert.equal(slug, 'next-feature');
    assert.ok(fs.existsSync(cdir), 'open PR change must not be archived');
    assert.ok(fs.existsSync(path.join(repo, 'openspec', 'changes', slug)));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('archive allowlist only permits openspec/ and AGENTS.md', () => {
  assert.equal(isArchiveAllowlistOnly(['openspec/specs/demo/spec.md', 'openspec/changes/archive/x/proposal.md']), true);
  assert.equal(isArchiveAllowlistOnly(['AGENTS.md']), true);
  assert.equal(isArchiveAllowlistOnly(['openspec/specs/demo/spec.md', 'src/index.js']), false);
  assert.equal(isArchiveAllowlistOnly(['package.json']), false);
  assert.equal(isArchiveAllowlistOnly([]), false);
});

test('resolveArchiveTargetBranch prefers explicit target, then .openspec.yaml targetBranch, then default branch', () => {
  const repo = makeRepo('asdlc-archive-target-');
  try {
    const cdir = addChange(repo, 'branch-change', { checked: true });
    fs.appendFileSync(path.join(cdir, '.openspec.yaml'), 'targetBranch: "release/2.x"\n');
    assert.equal(resolveArchiveTargetBranch(repo, 'branch-change', 'hotfix/1'), 'hotfix/1');
    assert.equal(resolveArchiveTargetBranch(repo, 'branch-change', null), 'release/2.x');
    const cdir2 = addChange(repo, 'default-change', { checked: true });
    assert.ok(fs.existsSync(cdir2));
    assert.equal(resolveArchiveTargetBranch(repo, 'default-change', null), 'main');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('publishArchivePr pushes isolated branch, targets original targetBranch, and always auto-merges with head-commit lock', () => {
  const repo = makeRepo('asdlc-archive-pr-');
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-archive-bare-'));
  try {
    git(['init', '--bare', '-q'], bare);
    git(['remote', 'add', 'origin', bare], repo);
    git(['push', '-u', 'origin', 'main'], repo);
    git(['checkout', '-b', 'release/2.x'], repo);
    git(['push', '-u', 'origin', 'release/2.x'], repo);

    git(['checkout', '-b', 'chore/archive-demo-feat', 'origin/release/2.x'], repo);
    fs.mkdirSync(path.join(repo, 'openspec', 'specs', 'demo'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'openspec', 'specs', 'demo', 'spec.md'), '# Archived\n');
    git(['add', 'openspec'], repo);
    git(['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'chore(asdlc): archive demo-feat'], repo);
    const sha = git(['rev-parse', 'HEAD'], repo);

    const ghCalls = [];
    const res = publishArchivePr(repo, ['demo-feat'], {
      baseBranch: 'origin/release/2.x',
      commitSha: sha,
      archiveBranch: 'chore/archive-demo-feat',
      origBranch: 'release/2.x',
      ghRunner: (args) => {
        ghCalls.push(args);
        if (args[0] === 'pr' && args[1] === 'create') return 'https://github.com/acme/demo/pull/99\n';
        if (args[0] === 'pr' && args[1] === 'merge' && !args.includes('--auto')) {
          throw new Error('required status checks pending');
        }
        return '';
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.stage, 'auto-queued');
    assert.equal(res.autoQueued, true);
    assert.equal(res.baseBranch, 'release/2.x');
    assert.equal(res.prUrl, 'https://github.com/acme/demo/pull/99');
    assert.deepEqual(ghCalls[0].slice(0, 6), ['pr', 'create', '--base', 'release/2.x', '--head', 'chore/archive-demo-feat']);
    assert.deepEqual(ghCalls[1], ['pr', 'merge', 'https://github.com/acme/demo/pull/99', '--squash', '--delete-branch', '--match-head-commit', sha]);
    assert.deepEqual(ghCalls[2], ['pr', 'merge', 'https://github.com/acme/demo/pull/99', '--auto', '--squash', '--delete-branch', '--match-head-commit', sha]);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(bare, { recursive: true, force: true });
  }
});
