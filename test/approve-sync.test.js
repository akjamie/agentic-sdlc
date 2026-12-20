import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { mergeChange } from '../src/commands/approve.js';

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

test('approve: fetches target, switches from merged spec branch, fast-forwards, and stamps approval', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-approve-sync-'));
  const remote = path.join(root, 'remote.git');
  const repo = path.join(root, 'repo');
  const work = path.join(root, 'work');
  try {
    git(['init', '--bare', '-q', remote], root);
    fs.mkdirSync(repo);
    git(['init', '-q', '-b', 'main'], repo);
    git(['config', 'user.email', 'test@example.com'], repo);
    git(['config', 'user.name', 'Test'], repo);
    fs.writeFileSync(path.join(repo, 'README.md'), '# Repo\n');
    git(['add', '.'], repo);
    git(['commit', '-qm', 'init main'], repo);
    git(['remote', 'add', 'origin', remote], repo);
    git(['push', '-qu', 'origin', 'main'], repo);

    const slug = 'feat-refund';
    git(['checkout', '-qb', `spec/${slug}`], repo);
    const cdir = path.join(repo, 'openspec', 'changes', slug);
    fs.mkdirSync(path.join(cdir, 'specs', 'refund'), { recursive: true });
    fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'schema: agentic-repo-change\nlevel: "L2"\nworkflowMode: "spec-first"\nstatus: "draft"\n');
    fs.writeFileSync(path.join(cdir, 'proposal.md'), '# Proposal\n\n## Why\nRefund.\n');
    fs.writeFileSync(path.join(cdir, 'specs', 'refund', 'spec.md'), '# Spec\n');
    git(['add', '.'], repo);
    git(['commit', '-qm', 'spec(feat-refund): add spec'], repo);
    git(['push', '-qu', 'origin', `spec/${slug}`], repo);

    // Simulate PR merge on the remote from a separate clone, leaving local
    // origin/main stale and the local checkout on spec/feat-refund.
    git(['clone', '-q', remote, work], root);
    git(['config', 'user.email', 'test@example.com'], work);
    git(['config', 'user.name', 'Test'], work);
    git(['checkout', '-q', '-b', `spec/${slug}`, `origin/spec/${slug}`], work);
    git(['checkout', '-q', 'main'], work);
    git(['merge', '-q', '--no-ff', `spec/${slug}`, '-m', 'Merge pull request #57'], work);
    git(['push', '-qu', 'origin', 'main'], work);
    const remoteMain = git(['rev-parse', 'main'], work);

    // Local remote-tracking ref is stale before approve runs.
    assert.notEqual(git(['rev-parse', 'origin/main'], repo), remoteMain);

    const approved = mergeChange(slug, { repoRoot: repo });
    assert.deepEqual(approved, [slug]);
    assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], repo), 'main', 'approve should switch clean checkout to target branch');
    assert.equal(git(['rev-parse', 'HEAD^1'], repo), remoteMain, 'approval stamp should sit on the fetched remote merge commit');
    const meta = fs.readFileSync(path.join(cdir, '.openspec.yaml'), 'utf8');
    assert.match(meta, /status:\s*"?ready_for_impl"?/);
    assert.match(meta, /specSha:\s*\S+/);
    assert.equal(fs.existsSync(path.join(cdir, 'review.md')), true);
    assert.match(git(['log', '-1', '--format=%s'], repo), /chore\(approve\): spec approved/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('approve: fails closed without switching branches when spec PR is not merged', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-approve-unmerged-'));
  try {
    git(['init', '-q', '-b', 'main'], repo);
    git(['config', 'user.email', 'test@example.com'], repo);
    git(['config', 'user.name', 'Test'], repo);
    fs.writeFileSync(path.join(repo, 'README.md'), '# Repo\n');
    git(['add', '.'], repo);
    git(['commit', '-qm', 'init main'], repo);
    git(['checkout', '-qb', 'spec/feat-refund'], repo);
    const cdir = path.join(repo, 'openspec', 'changes', 'feat-refund');
    fs.mkdirSync(path.join(cdir, 'specs', 'refund'), { recursive: true });
    fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'schema: agentic-repo-change\nlevel: "L2"\nworkflowMode: "spec-first"\nstatus: "draft"\n');
    fs.writeFileSync(path.join(cdir, 'proposal.md'), '# Proposal\n');
    fs.writeFileSync(path.join(cdir, 'specs', 'refund', 'spec.md'), '# Spec\n');
    git(['add', '.'], repo);
    git(['commit', '-qm', 'spec'], repo);

    assert.throws(
      () => mergeChange('feat-refund', { repoRoot: repo }),
      (err) => err?.code === 'SPEC_NOT_MERGED',
    );
    assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], repo), 'spec/feat-refund', 'failed approve must not leave user on main');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
