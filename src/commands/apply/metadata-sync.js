import fs from 'node:fs';
import path from 'node:path';
import { exists } from '../../lib/fs.js';
import { git } from '../../lib/git.js';
import { fail } from '../../lib/errors.js';

export function changeMetadataPaths(slug) {
  return [
    `openspec/changes/${slug}/.openspec.yaml`,
    `openspec/changes/${slug}/tasks.md`,
    `openspec/changes/${slug}/risk-assessment.yaml`,
    `openspec/changes/${slug}/risk-history.jsonl`,
  ];
}

export function managedChangeMetaPaths(slug) {
  return [
    `openspec/changes/${slug}/.openspec.yaml`,
    `openspec/changes/${slug}/tasks.md`,
  ];
}

/**
 * Return the set of managed metadata files (.openspec.yaml, tasks.md) that are
 * dirty (modified/staged/untracked) in `repoRoot`. Uses diff + ls-files rather
 * than `git status --porcelain` because `git()` trims stdout and can eat the
 * leading space on unstaged-modified (` M `) lines.
 */
export function listDirtyManagedMetaFiles(repoRoot, slug) {
  const paths = managedChangeMetaPaths(slug);
  const split = (out) => String(out || '')
    .split(/\r?\n/)
    .map((s) => s.trim().replace(/\\/g, '/'))
    .filter(Boolean);
  const tracked = split(git(['diff', '--name-only', 'HEAD', '--', ...paths], repoRoot, { allowFail: true }));
  const untracked = split(git(['ls-files', '--others', '--exclude-standard', '--', ...paths], repoRoot, { allowFail: true }));
  return new Set([...tracked, ...untracked]);
}

/**
 * Commit generated change metadata on the integration branch BEFORE the
 * independent review runs. Review credentials bind the exact integration HEAD;
 * leaving metadata (tasks checklist, .openspec.yaml, risk ledger) dirty until
 * auto-PR causes a post-review metadata commit and a permanently stale
 * review credential.
 *
 * Works in-place when the integration branch is already checked out; otherwise
 * uses a short-lived worktree so the user's current branch is untouched.
 */
export function syncChangeMetadataBeforeReview({ repoRoot, slug, integrationBranch }) {
  if (!integrationBranch) return null;
  const rels = changeMetadataPaths(slug).filter((rel) => exists(path.join(repoRoot, rel)));
  if (rels.length === 0) return null;

  const commitMetadata = (treePath) => {
    let changed = false;
    if (path.resolve(treePath) !== path.resolve(repoRoot)) {
      for (const rel of rels) {
        const src = path.join(repoRoot, rel);
        const dest = path.join(treePath, rel);
        const buf = fs.readFileSync(src);
        if (exists(dest) && Buffer.compare(fs.readFileSync(dest), buf) === 0) continue;
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, buf);
        changed = true;
      }
      if (!changed) return null;
    }
    git(['add', '--', ...rels], treePath, { allowFail: true });
    const staged = (git(['diff', '--cached', '--name-only'], treePath, { allowFail: true }) || '').trim();
    if (!staged) return null;
    git(['commit', '-m', `chore(${slug}): sync change metadata before review`], treePath, { allowFail: true });
    return (git(['rev-parse', 'HEAD'], treePath, { allowFail: true }) || '').trim() || null;
  };

  const currentBranch = (git(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot, { allowFail: true }) || '').trim();
  if (currentBranch === integrationBranch) {
    return commitMetadata(repoRoot);
  }

  const tmpWt = path.join(repoRoot, '.asdlc', 'worktrees', slug, `meta-sync-${process.pid}-${Date.now()}`);
  const added = git(['worktree', 'add', tmpWt, integrationBranch], repoRoot, { allowFail: true });
  if (added === null || !exists(tmpWt)) {
    fail(`Failed to prepare integration branch '${integrationBranch}' for change metadata sync`, {
      code: 'META_SYNC_WORKTREE_FAILED',
      hint: 'Ensure no other worktree is holding the integration branch, then retry `asdlc go`.',
    });
  }
  try {
    return commitMetadata(tmpWt);
  } finally {
    git(['worktree', 'remove', '--force', tmpWt], repoRoot, { allowFail: true });
    try { fs.rmSync(tmpWt, { recursive: true, force: true }); } catch { /* ignore cleanup */ }
  }
}

export function copyChangeSddState(repoRoot, targetRepoRoot, slug) {
  const srcDir = path.join(repoRoot, '.sdd', 'changes', slug);
  const dstDir = path.join(targetRepoRoot, '.sdd', 'changes', slug);
  if (!exists(srcDir)) return;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const name of ['runner-events.jsonl', 'dag-state.json', 'tasks.yaml']) {
    const src = path.join(srcDir, name);
    if (exists(src)) fs.copyFileSync(src, path.join(dstDir, name));
  }
}

export function copyChangeSddRuns(srcRoot, dstRoot, slug, { prefix = '' } = {}) {
  const srcRuns = path.join(srcRoot, '.sdd', 'changes', slug, 'runs');
  const dstRuns = path.join(dstRoot, '.sdd', 'changes', slug, 'runs');
  if (!exists(srcRuns)) return;
  fs.mkdirSync(dstRuns, { recursive: true });
  for (const ent of fs.readdirSync(srcRuns, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    if (prefix && !ent.name.startsWith(prefix)) continue;
    fs.cpSync(path.join(srcRuns, ent.name), path.join(dstRuns, ent.name), { recursive: true, force: true });
  }
}

/**
 * Isolated workspace for auto-PR/verify. Never switches the user's dirty checkout.
 * For non-in-place runs, checks out the integration branch in a short-lived worktree,
 * copies ignored ledger state (review credential), and cleans up afterwards.
 */
export function prepareAutoPrWorkspace({ repoRoot, slug, integrationBranch, inPlace = false }) {
  if (inPlace) {
    return { repoRoot, temporary: false, cleanup: () => {} };
  }
  const tmpWt = path.join(repoRoot, '.asdlc', 'worktrees', slug, `pr-${process.pid}-${Date.now()}`);
  const added = git(['worktree', 'add', tmpWt, integrationBranch], repoRoot, { allowFail: true });
  if (added === null || !exists(tmpWt)) {
    fail(`Failed to create isolated PR worktree for integration branch '${integrationBranch}'`, {
      code: 'AUTO_PR_WORKTREE_FAILED',
      hint: 'Ensure the integration branch is not checked out in another worktree, then re-run `asdlc go <ID>`.',
    });
  }
  copyChangeSddState(repoRoot, tmpWt, slug);
  return {
    repoRoot: tmpWt,
    temporary: true,
    cleanup: () => {
      copyChangeSddState(tmpWt, repoRoot, slug);
      copyChangeSddRuns(tmpWt, repoRoot, slug, { prefix: 'pr-fix-' });
      git(['worktree', 'remove', '--force', tmpWt], repoRoot, { allowFail: true });
      try { fs.rmSync(tmpWt, { recursive: true, force: true }); } catch { /* ignore cleanup */ }
    },
  };
}

export function snapshotChangeSddState(repoRoot, slug) {
  const dir = path.join(repoRoot, '.sdd', 'changes', slug);
  const snap = new Map();
  if (!exists(dir)) return snap;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isFile()) snap.set(ent.name, fs.readFileSync(path.join(dir, ent.name)));
  }
  return snap;
}

export function restoreChangeSddState(repoRoot, slug, snap) {
  const dir = path.join(repoRoot, '.sdd', 'changes', slug);
  if (!exists(dir)) fs.mkdirSync(dir, { recursive: true });
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isFile() && !snap.has(ent.name)) {
      try { fs.rmSync(path.join(dir, ent.name), { force: true }); } catch { /* ignore */ }
    }
  }
  for (const [name, buf] of snap) {
    fs.writeFileSync(path.join(dir, name), buf);
  }
}

/**
 * Create an isolated temporary worktree on `prHeadBranch` (or detached at
 * `origin/<prHeadBranch>` / `prHeadOid`) so `asdlc fix <PR>` works in goal mode
 * directly from any branch without forcing a manual `git checkout`.
 */
export function preparePrFixWorktree({ repoRoot, slug, prRef, prHeadBranch, prHeadOid = null }) {
  git(['fetch', 'origin', prHeadBranch], repoRoot, { allowFail: true });
  const tmpWt = path.join(repoRoot, '.asdlc', 'worktrees', slug, `pr-fix-${prRef}-${process.pid}-${Date.now()}`);
  fs.mkdirSync(path.dirname(tmpWt), { recursive: true });
  // Prefer checking out the remote PR head detached (works even if the branch
  // is currently checked out in another worktree); push uses explicit refspec.
  const startRef = prHeadOid
    && git(['cat-file', '-e', `${prHeadOid}^{commit}`], repoRoot, { allowFail: true }) !== null
    ? prHeadOid
    : `origin/${prHeadBranch}`;
  const added = git(['worktree', 'add', '--detach', tmpWt, startRef], repoRoot, { allowFail: true });
  if (added === null || !exists(tmpWt)) {
    fail(`Failed to create isolated worktree for PR #${prRef} (${prHeadBranch})`, {
      code: 'PR_FIX_WORKTREE_FAILED',
      hint: `Run \`git checkout ${prHeadBranch}\` and re-run \`asdlc fix ${prRef}\`.`,
    });
  }
  copyChangeSddState(repoRoot, tmpWt, slug);
  return {
    repoRoot: tmpWt,
    detached: true,
    cleanup: () => {
      copyChangeSddState(tmpWt, repoRoot, slug);
      copyChangeSddRuns(tmpWt, repoRoot, slug, { prefix: 'pr-fix-' });
      git(['worktree', 'remove', '--force', tmpWt], repoRoot, { allowFail: true });
      try { fs.rmSync(tmpWt, { recursive: true, force: true }); } catch { /* ignore cleanup */ }
    },
  };
}

/**
 * Resolve the latest recorded integration branch for `slug` from
 * `.sdd/changes/<slug>/dag-state.json`, if that ref exists locally or on origin.
 * Single shared branch/worktree contract for `verify`, `test`, and `review`.
 */
export function resolveIntegrationBranch(repoRoot, slug) {
  const statePath = path.join(repoRoot, '.sdd', 'changes', slug, 'dag-state.json');
  if (!exists(statePath)) return null;
  let branch = null;
  try {
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    branch = state?.run?.integrationBranch || null;
  } catch {
    return null;
  }
  if (!branch) return null;
  if (git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repoRoot, { allowFail: true })) {
    return { branch, ref: branch };
  }
  if (git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], repoRoot, { allowFail: true })) {
    return { branch, ref: `origin/${branch}` };
  }
  return null;
}

/**
 * Run a read-only operation (`verify`, `test`, `review`) against the change's
 * recorded integration branch when the user's current checkout is on another
 * branch. Leaves the user's checkout completely untouched and always cleans up
 * the temporary detached worktree.
 */
export function withIntegrationWorktree({ repoRoot, slug, label = 'check', quiet = false, json = false }, fn) {
  const resolved = resolveIntegrationBranch(repoRoot, slug);
  const currentBranch = (git(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot, { allowFail: true }) || '').trim();
  const resolvedSha = resolved ? git(['rev-parse', resolved.ref], repoRoot, { allowFail: true }) : null;
  const currentSha = git(['rev-parse', 'HEAD'], repoRoot, { allowFail: true });
  if (!resolved || currentBranch === resolved.branch || (currentBranch === 'HEAD' && resolvedSha && currentSha === resolvedSha)) {
    return fn(repoRoot, { switched: false, integrationBranch: resolved?.branch || null });
  }
  const tmpWt = path.join(repoRoot, '.asdlc', 'worktrees', slug, `${label}-${process.pid}-${Date.now()}`);
  fs.mkdirSync(path.dirname(tmpWt), { recursive: true });
  const added = git(['worktree', 'add', '--detach', tmpWt, resolved.ref], repoRoot, { allowFail: true });
  if (added === null || !exists(tmpWt)) {
    return fn(repoRoot, { switched: false, integrationBranch: resolved.branch });
  }
  if (!quiet && !json) {
    process.stdout.write(`• [${slug}] Using integration branch '${resolved.branch}' (current branch '${currentBranch || 'detached'}' left untouched)\n`);
  }
  copyChangeSddState(repoRoot, tmpWt, slug);
  const cleanup = () => {
    git(['worktree', 'remove', '--force', tmpWt], repoRoot, { allowFail: true });
    try { fs.rmSync(tmpWt, { recursive: true, force: true }); } catch { /* ignore cleanup */ }
  };
  let isAsync = false;
  try {
    const out = fn(tmpWt, { switched: true, integrationBranch: resolved.branch });
    if (out && typeof out.then === 'function') {
      isAsync = true;
      return out.finally(cleanup);
    }
    return out;
  } finally {
    if (!isAsync) cleanup();
  }
}
