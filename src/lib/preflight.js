import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { git, resolveDefaultBranch } from './git.js';
import { fail } from './errors.js';
import { log } from './log.js';

/**
 * Parse `git status --porcelain -uall` into normalized change entries.
 * Uses raw stdout (NOT the trimmed `git()` helper) so the leading status
 * column of the first line is preserved (e.g. " M tracked.txt").
 */
export function listWorktreeChanges(repoRoot) {
  let raw = '';
  try {
    raw = execFileSync('git', ['-c', 'core.quotepath=off', 'status', '--porcelain', '-uall'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return [];
  }
  return raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const status = line.slice(0, 2);
      let changedPath = line.slice(3).trim().replace(/^"(.*)"$/, '$1');
      if (changedPath.includes(' -> ')) changedPath = changedPath.split(' -> ').pop().trim();
      return { status, path: changedPath.replace(/\\/g, '/') };
    });
}

export function formatDirtyPaths(changes = [], limit = 12) {
  const shown = changes.slice(0, limit).map((c) => `  ${c.status.trim() || '?'} ${c.path}`);
  if (changes.length > limit) shown.push(`  … ${changes.length - limit} more`);
  return shown.join('\n');
}

/**
 * Fail-closed dirty-worktree precondition. This is intentionally separate from
 * branch switching so IDE/agent and guided flows can opt out of automatic mutation
 * while still receiving a structured error.
 */
export function assertCleanWorktree(repoRoot, {
  code = 'DIRTY_WORKTREE',
  hint = 'Commit or stash local changes before continuing.',
  ignorePaths = [],
} = {}) {
  const ignore = new Set(ignorePaths.map((p) => String(p).replace(/\\/g, '/')));
  const changes = listWorktreeChanges(repoRoot).filter((c) => !ignore.has(c.path));
  if (changes.length === 0) return;
  fail(`Working tree has uncommitted changes:\n${formatDirtyPaths(changes)}`, {
    code,
    hint,
  });
}

export function resolveLocalBaseBranch(repoRoot, opts = {}) {
  const explicit = opts.targetBranch || opts.protectedBranch || opts.baseBranch;
  if (explicit) return String(explicit).replace(/^origin\//, '');
  return resolveDefaultBranch(repoRoot).replace(/^origin\//, '');
}

export function currentBranchName(repoRoot) {
  return (git(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot, { allowFail: true }) || '').trim();
}

/**
 * Standalone `asdlc new` execution-context preflight:
 * - refuses dirty checkouts that would pollute a base branch / later auto-PR;
 * - moves a clean checkout onto the base branch before scaffolding unless --resume;
 * - does not auto-clean or stash anything.
 */
export function preflightStandaloneNew(repoRoot, opts = {}) {
  const baseBranch = resolveLocalBaseBranch(repoRoot, opts);
  const current = currentBranchName(repoRoot);
  if (opts.resume) {
    return { baseBranch, currentBranch: current, switchedFrom: null };
  }
  assertCleanWorktree(repoRoot, {
    code: 'DIRTY_WORKTREE',
    hint: 'Commit or stash local changes, or finish the previous archive/metadata update before starting a new change.',
  });
  if (current === baseBranch) {
    return { baseBranch, currentBranch: current, switchedFrom: null };
  }
  const existsBase = git(['rev-parse', '--verify', `refs/heads/${baseBranch}`], repoRoot, { allowFail: true }) !== null;
  let checkoutOut = null;
  if (existsBase) {
    checkoutOut = git(['checkout', baseBranch], repoRoot, { allowFail: true });
  } else {
    // Try to create a local tracking branch from origin/<baseBranch>.
    checkoutOut = git(['checkout', '-b', baseBranch, '--track', `origin/${baseBranch}`], repoRoot, { allowFail: true });
  }
  const after = currentBranchName(repoRoot);
  if (checkoutOut === null || after !== baseBranch) {
    fail(`Cannot start a new change from stale branch '${current || 'detached'}'`, {
      code: 'BRANCH_PREFLIGHT_FAILED',
      hint: `Run: git checkout ${baseBranch} && asdlc new ...`,
    });
  }
  log.info(`preflight: switched to base branch '${baseBranch}' from '${current || 'detached'}'`);
  return { baseBranch, currentBranch: after, switchedFrom: current };
}

export function isPathInsideRoot(repoRoot, rel) {
  const abs = path.resolve(repoRoot, rel);
  const root = path.resolve(repoRoot) + path.sep;
  return abs.startsWith(root);
}
