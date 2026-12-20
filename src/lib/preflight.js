import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { git, resolveDefaultBranch } from './git.js';
import { exists } from './fs.js';
import { readYaml } from './yaml.js';
import { fail } from './errors.js';
import { printPreflightReport } from './tui.js';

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

function readPolicySourceBranch(repoRoot) {
  for (const rel of ['.sdlc/policy.yaml', '.sdd/policy.yaml']) {
    const p = path.join(repoRoot, rel);
    if (!exists(p)) continue;
    try {
      const y = readYaml(p) || {};
      // `source_branch` is the branch-point default; `base_branch` is read only as legacy fallback.
      const raw = y?.branching?.source_branch ?? y?.branching?.base_branch ?? y?.source_branch ?? y?.base_branch;
      if (raw) return String(raw).replace(/^origin\//, '');
    } catch { /* ignore malformed policy here; policy loader validates later */ }
  }
  return null;
}

export function resolveSourceBranch(repoRoot, opts = {}) {
  const explicit = opts.sourceBranch || opts.source || opts.targetBranch || opts.protectedBranch || opts.baseBranch;
  if (explicit) return String(explicit).replace(/^origin\//, '');
  const envValue = opts.env?.ASDLC_SOURCE_BRANCH || opts.env?.ASDLC_BASE_BRANCH
    || process.env.ASDLC_SOURCE_BRANCH || process.env.ASDLC_BASE_BRANCH;
  if (envValue) return String(envValue).replace(/^origin\//, '');
  const policySource = readPolicySourceBranch(repoRoot);
  if (policySource) return policySource;
  return resolveDefaultBranch(repoRoot).replace(/^origin\//, '');
}

/**
 * Resolve the concrete source branch/ref/SHA used as the start point for a new change.
 * Prefers origin/<sourceBranch> when present; otherwise the local source branch.
 */
export function resolveSourceRefInfo(repoRoot, opts = {}) {
  const sourceBranch = resolveSourceBranch(repoRoot, opts);
  const originRef = `origin/${sourceBranch}`;
  const hasOriginRef = git(['rev-parse', '--verify', originRef], repoRoot, { allowFail: true }) !== null;
  const sourceRef = hasOriginRef ? originRef : sourceBranch;
  const sourceSha = (git(['rev-parse', '--verify', sourceRef], repoRoot, { allowFail: true }) || '').trim() || null;
  return { sourceBranch, sourceRef, sourceSha };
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
  const sourceBranch = resolveSourceBranch(repoRoot, opts);
  const current = currentBranchName(repoRoot);
  if (opts.resume) {
    return { ...resolveSourceRefInfo(repoRoot, opts), currentBranch: current, switchedFrom: null };
  }
  assertCleanWorktree(repoRoot, {
    code: 'DIRTY_WORKTREE',
    hint: 'Commit or stash local changes, or finish the previous archive/metadata update before starting a new change.',
  });

  // Refresh the source from origin when available so new branches never start
  // from a stale local branch.
  const hasOriginRemote = git(['remote', 'get-url', 'origin'], repoRoot, { allowFail: true }) !== null;
  if (hasOriginRemote && opts.fetch !== false && !process.env.NODE_TEST_CONTEXT) {
    git(['fetch', '--quiet', '--no-tags', 'origin', sourceBranch], repoRoot, { allowFail: true });
  }

  let switchedFrom = null;
  let fastForwarded = 0;
  if (current !== sourceBranch) {
    const existsSource = git(['rev-parse', '--verify', `refs/heads/${sourceBranch}`], repoRoot, { allowFail: true }) !== null;
    let checkoutOut = null;
    if (existsSource) {
      checkoutOut = git(['checkout', sourceBranch], repoRoot, { allowFail: true });
    } else {
      checkoutOut = git(['checkout', '-b', sourceBranch, '--track', `origin/${sourceBranch}`], repoRoot, { allowFail: true });
    }
    const afterCheckout = currentBranchName(repoRoot);
    if (checkoutOut === null || afterCheckout !== sourceBranch) {
      fail(`Cannot start a new change from stale branch '${current || 'detached'}'`, {
        code: 'BRANCH_PREFLIGHT_FAILED',
        hint: `Run: git checkout ${sourceBranch} && asdlc new ...`,
      });
    }
    switchedFrom = current || 'detached';
  }

  const originRef = `origin/${sourceBranch}`;
  const hasOriginRef = git(['rev-parse', '--verify', originRef], repoRoot, { allowFail: true }) !== null;
  if (hasOriginRef) {
    const counts = (git(['rev-list', '--left-right', '--count', `${sourceBranch}...${originRef}`], repoRoot, { allowFail: true }) || '').trim();
    const [aheadRaw, behindRaw] = counts.split(/\s+/);
    const ahead = Number(aheadRaw) || 0;
    const behind = Number(behindRaw) || 0;
    if (ahead > 0) {
      fail(`Source branch '${sourceBranch}' is ahead of '${originRef}' by ${ahead} commit(s)`, {
        code: 'SOURCE_BRANCH_AHEAD',
        hint: `Push or reset '${sourceBranch}' so new branches do not include unpushed commits; then retry.`,
      });
    }
    if (behind > 0) {
      const ff = git(['merge', '--ff-only', originRef], repoRoot, { allowFail: true });
      if (ff === null) {
        fail(`Cannot fast-forward '${sourceBranch}' to '${originRef}' (${behind} commit(s) behind)`, {
          code: 'SOURCE_BRANCH_SYNC_FAILED',
          hint: `Resolve local source branch state, then retry asdlc new.`,
        });
      }
      fastForwarded = behind;
    }
  }

  const info = resolveSourceRefInfo(repoRoot, opts);
  printPreflightReport({
    ...info,
    switchedFrom,
    fastForwarded,
    verbose: Boolean(opts.verbose),
    quiet: Boolean(opts.quiet),
    json: Boolean(opts.json),
  });
  return { ...info, currentBranch: currentBranchName(repoRoot), switchedFrom: current === sourceBranch ? null : current };
}

export function isPathInsideRoot(repoRoot, rel) {
  const abs = path.resolve(repoRoot, rel);
  const root = path.resolve(repoRoot) + path.sep;
  return abs.startsWith(root);
}
