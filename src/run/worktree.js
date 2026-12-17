import fs from 'node:fs';
import path from 'node:path';
import { git } from '../lib/git.js';
import { fail } from '../lib/errors.js';
import { isScopeWithinEnvelope, normalizeRepoRelPath } from './tasks-schema.js';
import { isIgnoredUntrackedArtifact } from './testing.js';

export function integrationBranchName(slug, runId) {
  return `asdlc/int/${slug}/${runId}`;
}

export function taskBranchName(slug, runId, taskId, attempt = 1) {
  const safeTask = String(taskId).replace(/[^a-zA-Z0-9._-]/g, '-');
  return attempt > 1
    ? `asdlc/task/${slug}/${runId}/${safeTask}-a${attempt}`
    : `asdlc/task/${slug}/${runId}/${safeTask}`;
}

export function runWorktreesRoot(repoRoot, slug, runId) {
  return path.join(repoRoot, '.asdlc', 'worktrees', slug, runId);
}

function runGitChecked(args, cwd, label) {
  const out = git(args, cwd, { allowFail: true });
  if (out === null) {
    fail(`git ${label} failed: git ${args.join(' ')}`, { code: 'GIT_WORKTREE_ERROR' });
  }
  return out.trim();
}

/**
 * Create (or reuse) the dedicated integration branch and worktree for a run.
 * Never checks out into the user's primary working tree.
 */
export function ensureIntegrationWorktree(repoRoot, slug, runId, { baseRef = 'HEAD' } = {}) {
  const branch = integrationBranchName(slug, runId);
  const root = runWorktreesRoot(repoRoot, slug, runId);
  const intDir = path.join(root, '_integration');
  fs.mkdirSync(root, { recursive: true });

  const branchExists = git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repoRoot, { allowFail: true }) !== null;
  if (!branchExists) {
    runGitChecked(['branch', branch, baseRef], repoRoot, 'create integration branch');
  }

  if (!fs.existsSync(intDir)) {
    runGitChecked(['worktree', 'add', intDir, branch], repoRoot, 'add integration worktree');
  }

  const head = runGitChecked(['rev-parse', 'HEAD'], intDir, 'read integration HEAD');
  return { branch, worktreePath: intDir, headSha: head };
}

/**
 * Create an isolated task worktree branched from the current integration HEAD.
 */
function safeRmDir(targetPath) {
  if (!targetPath || !fs.existsSync(targetPath)) return;
  try {
    fs.rmSync(targetPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Best-effort cleanup on Windows when antivirus/child handles briefly hold EPERM/EBUSY
  }
}

export function createTaskWorktree(repoRoot, slug, runId, taskId, { fromRef, attempt = 1 } = {}) {
  const intBranch = fromRef || integrationBranchName(slug, runId);
  const branch = taskBranchName(slug, runId, taskId, attempt);
  const root = runWorktreesRoot(repoRoot, slug, runId);
  const safeTask = String(taskId).replace(/[^a-zA-Z0-9._-]/g, '-');
  const wtDir = path.join(root, `task-${safeTask}`);

  if (fs.existsSync(wtDir)) {
    git(['worktree', 'remove', '--force', wtDir], repoRoot, { allowFail: true });
    safeRmDir(wtDir);
  }
  git(['branch', '-D', branch], repoRoot, { allowFail: true });

  const baseSha = runGitChecked(['rev-parse', intBranch], repoRoot, 'resolve integration base');
  runGitChecked(['worktree', 'add', '-b', branch, wtDir, baseSha], repoRoot, `add task worktree ${taskId}`);
  return { branch, worktreePath: wtDir, baseSha };
}

export function removeTaskWorktree(repoRoot, worktreePath, taskBranch = null) {
  if (worktreePath && fs.existsSync(worktreePath)) {
    git(['worktree', 'remove', '--force', worktreePath], repoRoot, { allowFail: true });
    safeRmDir(worktreePath);
  }
  if (taskBranch) {
    git(['branch', '-D', taskBranch], repoRoot, { allowFail: true });
  }
}

export function cleanupRunWorktrees(repoRoot, slug, runId) {
  const root = runWorktreesRoot(repoRoot, slug, runId);
  if (!fs.existsSync(root)) return;
  for (const entry of fs.readdirSync(root)) {
    const full = path.join(root, entry);
    git(['worktree', 'remove', '--force', full], repoRoot, { allowFail: true });
    safeRmDir(full);
  }
  safeRmDir(root);
  git(['worktree', 'prune'], repoRoot, { allowFail: true });
}

/**
 * List files changed in task worktree relative to baseSha (including untracked files).
 */
export function getWorktreeChangedFiles(worktreePath, baseSha) {
  const committed = git(['diff', '--name-only', baseSha, 'HEAD'], worktreePath, { allowFail: true }) || '';
  const staged = git(['diff', '--name-only', '--cached'], worktreePath, { allowFail: true }) || '';
  const unstaged = git(['diff', '--name-only'], worktreePath, { allowFail: true }) || '';
  const untracked = git(['ls-files', '--others', '--exclude-standard'], worktreePath, { allowFail: true }) || '';

  const files = new Set();
  for (const block of [committed, staged, unstaged]) {
    for (const line of block.split(/\r?\n/)) {
      const f = normalizeRepoRelPath(line);
      if (f) files.add(f);
    }
  }
  for (const line of untracked.split(/\r?\n/)) {
    const f = normalizeRepoRelPath(line);
    if (f && !isIgnoredUntrackedArtifact(f)) files.add(f);
  }
  return [...files];
}

/**
 * Verify all changed files in a task worktree stay within its declared scope.
 */
export function checkWorktreeScope(worktreePath, baseSha, taskScope = [], { ignorePrefixes = [] } = {}) {
  const changed = getWorktreeChangedFiles(worktreePath, baseSha)
    .filter((f) => !ignorePrefixes.some((p) => f === p.replace(/\/$/, '') || f.startsWith(p)));
  const violations = changed.filter((f) => !isScopeWithinEnvelope(f, taskScope));
  return {
    ok: violations.length === 0,
    changed,
    violations,
  };
}

/**
 * Merge a completed task branch into the integration worktree using `git merge --no-ff`.
 * Never uses rebase, preserving all evidence commit SHAs.
 */
export function mergeTaskNoFf(integrationWorktreePath, taskBranch, taskId) {
  const beforeHead = runGitChecked(['rev-parse', 'HEAD'], integrationWorktreePath, 'read pre-merge HEAD');
  const res = git(
    ['merge', '--no-ff', '--no-edit', '-m', `asdlc: merge task ${taskId}`, taskBranch],
    integrationWorktreePath,
    { allowFail: true }
  );

  if (res === null) {
    git(['merge', '--abort'], integrationWorktreePath, { allowFail: true });
    return { ok: false, conflict: true, noChanges: false, mergeCommit: null };
  }

  const mergeCommit = runGitChecked(['rev-parse', 'HEAD'], integrationWorktreePath, 'read merge commit');
  if (mergeCommit === beforeHead) {
    return { ok: false, conflict: false, noChanges: true, mergeCommit: null };
  }

  return { ok: true, conflict: false, noChanges: false, mergeCommit };
}
