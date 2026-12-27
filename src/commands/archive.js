import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { exists, readText, ensureDir, copyTree, removeDir, listDir, walkFiles } from '../lib/fs.js';
import { changeDir, openspecDir } from '../lib/paths.js';
import { requireRepo, toChangeSlug } from '../lib/cliutil.js';
import { runOpenspec } from '../lib/openspec.js';
import { refreshAgents } from '../lib/agents.js';
import { ensureFreshGraph } from '../lib/graphify.js';
import { git, resolveDefaultBranch, safeCommit, headSha } from '../lib/git.js';
import { readYaml, writeYaml } from '../lib/yaml.js';
import { fail } from '../lib/errors.js';
import { log } from '../lib/log.js';
import { recordEvent } from '../lib/telemetry.js';

export const CONSTITUTIONAL_PATHS = [
  'AGENTS.md',
  '.sdd/policy.yaml',
  '.sdlc/policy.yaml',
  'openspec/config.yaml',
];

export function isConstitutionalChange(repoRoot, opts = {}) {
  if (opts.constitutional === true || opts.agents === true) return true;

  const statusOut = git(['status', '--porcelain', '-uall'], repoRoot, { allowFail: true }) ?? '';
  const statusFiles = statusOut
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*\S+\s+/, '').trim())
    .filter(Boolean);

  const commitFilesOut = git(['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'], repoRoot, { allowFail: true }) ?? '';
  const commitFiles = commitFilesOut
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  const allTouched = new Set([...statusFiles, ...commitFiles]);

  for (const rawFile of allTouched) {
    const file = rawFile.replace(/\\/g, '/');
    for (const cp of CONSTITUTIONAL_PATHS) {
      if (file === cp || file.startsWith(`${cp}/`)) {
        return true;
      }
    }
  }

  return false;
}

function compactChangeFallback(repoRoot, slug) {
  const cdir = changeDir(repoRoot, slug);
  if (!exists(cdir)) return;

  const specsSrc = path.join(cdir, 'specs');
  if (exists(specsSrc)) {
    const specRelFiles = walkFiles(specsSrc).filter((f) => f.endsWith('spec.md'));
    for (const rel of specRelFiles) {
      const srcFile = path.join(specsSrc, rel);
      const destFile = path.join(openspecDir(repoRoot), 'specs', rel);
      ensureDir(path.dirname(destFile));
      fs.copyFileSync(srcFile, destFile);
    }
  }

  const stamp = new Date().toISOString().slice(0, 10);
  const archiveDest = path.join(openspecDir(repoRoot), 'changes', 'archive', `${stamp}-${slug}`);
  ensureDir(path.dirname(archiveDest));
  copyTree(cdir, archiveDest);
  removeDir(cdir);
}

/**
 * Check whether every staged path belongs to the safe archive allowlist
 * (`openspec/` or `AGENTS.md`). Prevents accidental code edits from being
 * auto-merged by an archive PR.
 */
export function isArchiveAllowlistOnly(paths = []) {
  return paths.length > 0 && paths.every((raw) => {
    const p = String(raw || '').trim().replace(/\\/g, '/');
    return p === 'AGENTS.md' || p.startsWith('openspec/');
  });
}

function stripOriginPrefix(ref) {
  return String(ref || '').trim().replace(/^refs\/heads\//, '').replace(/^origin\//, '');
}

/**
 * Resolve the archive target branch for a change:
 * explicit `opts.targetBranch` -> `.openspec.yaml` `targetBranch` -> repo default branch.
 */
export function resolveArchiveTargetBranch(repoRoot, slug, explicitTarget = null) {
  if (explicitTarget) return explicitTarget;
  if (slug) {
    const meta = readActiveChangeMeta(repoRoot, slug);
    if (meta?.targetBranch) return meta.targetBranch;
  }
  return resolveDefaultBranch(repoRoot);
}

/**
 * Create an isolated `chore/archive-<slug>` branch from `baseRef`, commit
 * allowlisted archive files, push, open a PR targeting `baseBranch`, and
 * always auto-merge (for any risk level L0-L3) using `--match-head-commit`.
 */
export function publishArchivePr(repoRoot, slugs, {
  baseBranch,
  commitSha,
  archiveBranch,
  origBranch = null,
  ghRunner = null,
} = {}) {
  const cleanBase = stripOriginPrefix(baseBranch);
  const list = (Array.isArray(slugs) ? slugs : [slugs]).filter(Boolean);
  const runGh = ghRunner || ((args) => execFileSync('gh', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 60000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }));

  const pushed = git(['push', '-u', 'origin', archiveBranch], repoRoot, { allowFail: true });
  if (pushed === null) {
    return { ok: false, stage: 'push', branch: archiveBranch, baseBranch: cleanBase, commitSha, merged: false, prUrl: null };
  }

  const title = list.length === 1
    ? `chore(archive): archive ${list[0]}`
    : `chore(archive): archive merged changes (${list.join(', ')})`;
  const body = [
    `Archives completed change(s) into \`openspec/changes/archive/\` and syncs living specs under \`openspec/specs/\`.`,
    '',
    `- **Changes**: ${list.map((s) => `\`${s}\``).join(', ')}`,
    `- **Target branch**: \`${cleanBase}\``,
    `- **Head commit**: \`${commitSha}\``,
    `- **Policy**: Pure \`openspec/\` / \`AGENTS.md\` archive PR — auto-merge enabled for all risk levels.`,
  ].join('\n');

  let prUrl = null;
  try {
    prUrl = String(runGh(['pr', 'create', '--base', cleanBase, '--head', archiveBranch, '--title', title, '--body', body]) || '').trim();
  } catch (err) {
    return { ok: false, stage: 'pr-create', branch: archiveBranch, baseBranch: cleanBase, commitSha, merged: false, prUrl: null, error: err.message };
  }

  const prRef = prUrl || archiveBranch;
  let merged = false;
  let autoQueued = false;
  try {
    runGh(['pr', 'merge', prRef, '--squash', '--delete-branch', '--match-head-commit', commitSha]);
    merged = true;
  } catch {
    try {
      runGh(['pr', 'merge', prRef, '--auto', '--squash', '--delete-branch', '--match-head-commit', commitSha]);
      autoQueued = true;
    } catch (err) {
      return { ok: true, stage: 'merge-pending', branch: archiveBranch, baseBranch: cleanBase, commitSha, merged: false, autoQueued: false, prUrl, error: err.message };
    }
  }

  if (merged) {
    git(['fetch', 'origin', cleanBase], repoRoot, { allowFail: true });
    if (origBranch && origBranch === cleanBase) {
      git(['checkout', cleanBase], repoRoot, { allowFail: true });
      git(['pull', '--ff-only', 'origin', cleanBase], repoRoot, { allowFail: true });
    }
  }

  return { ok: true, stage: merged ? 'merged' : 'auto-queued', branch: archiveBranch, baseBranch: cleanBase, commitSha, merged, autoQueued, prUrl };
}

/**
 * Stage and commit archive compaction output. Archive output must not remain as
 * uncommitted working-tree debt.
 */
export function commitArchiveChanges(repoRoot, slugs = [], { message = null, allowOnlyAllowlist = false } = {}) {
  const list = (Array.isArray(slugs) ? slugs : [slugs]).filter(Boolean);
  if (list.length === 0) return null;
  const paths = ['openspec/changes', 'openspec/specs'];
  if (exists(path.join(repoRoot, 'AGENTS.md'))) paths.push('AGENTS.md');
  git(['add', '-A', '--', ...paths], repoRoot, { allowFail: true });
  const stagedRaw = (git(['diff', '--cached', '--name-only'], repoRoot, { allowFail: true }) ?? '').trim();
  if (!stagedRaw) return null;
  const stagedFiles = stagedRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (allowOnlyAllowlist && !isArchiveAllowlistOnly(stagedFiles)) {
    git(['reset', 'HEAD', '--', ...stagedFiles], repoRoot, { allowFail: true });
    throw new Error(`Archive allowlist violation: unexpected staged path(s): ${stagedFiles.join(', ')}`);
  }
  const msg = message || (list.length === 1
    ? `chore(asdlc): archive ${list[0]}`
    : `chore(asdlc): archive merged changes (${list.join(', ')})`);
  safeCommit(repoRoot, msg);
  return headSha(repoRoot);
}

/**
 * List active changes that are already merged and complete on targetRef.
 * Open/unmerged PR changes are not present (or not complete) on targetRef and
 * therefore stay active.
 */
export function findMergedUnarchivedChanges(repoRoot, { targetBranch = null } = {}) {
  const changesRoot = path.join(openspecDir(repoRoot), 'changes');
  if (!exists(changesRoot)) return [];
  const targetRef = targetBranch || resolveDefaultBranch(repoRoot);
  const entries = fs.readdirSync(changesRoot, { withFileTypes: true });
  return entries
    .filter((ent) => ent.isDirectory() && ent.name !== 'archive' && !ent.name.startsWith('.'))
    .map((ent) => ent.name)
    .filter((slug) => isChangeMergedAndComplete(repoRoot, slug, targetRef));
}

/**
 * Best-effort refresh of the remote target ref before archive-debt checks.
 * Never throws: offline / no-origin / detached environments simply keep the
 * existing refs and the caller proceeds with local knowledge.
 */
export function refreshArchiveTargetRef(repoRoot, targetRef, { fetch = true } = {}) {
  if (fetch === false || process.env.NODE_TEST_CONTEXT) return false;
  const remoteUrl = git(['remote', 'get-url', 'origin'], repoRoot, { allowFail: true });
  if (!remoteUrl) return false;
  const branch = String(targetRef || resolveDefaultBranch(repoRoot)).replace(/^origin\//, '');
  const res = git(['fetch', '--quiet', '--no-tags', 'origin', branch], repoRoot, { allowFail: true });
  return res !== null;
}

function readActiveChangeMeta(repoRoot, slug) {
  const metaPath = path.join(changeDir(repoRoot, slug), '.openspec.yaml');
  if (!exists(metaPath)) return {};
  try {
    return readYaml(metaPath) ?? {};
  } catch {
    const text = readText(metaPath);
    const pick = (key) => {
      const m = text.match(new RegExp(`^\\s*${key}:\\s*['"]?([^\\s'"]+)['"]?\\s*$`, 'm'));
      return m ? m[1] : null;
    };
    return {
      status: pick('status'),
      prUrl: pick('prUrl'),
      prNumber: pick('prNumber'),
      lastPrType: pick('lastPrType'),
      targetBranch: pick('targetBranch'),
    };
  }
}

function parsePrNumber(prUrl, prNumber) {
  if (Number.isFinite(Number(prNumber)) && Number(prNumber) > 0) return Number(prNumber);
  const m = String(prUrl || '').match(/\/(?:pull|merge_requests)\/(\d+)(?:$|[/?#])/);
  return m ? Number(m[1]) : null;
}

function fetchPrReviewState(repoRoot, { prUrl, prNumber }, opts = {}) {
  if (typeof opts.fetchPrState === 'function') {
    try {
      return opts.fetchPrState({ repoRoot, prUrl, prNumber }) || { state: 'unverified' };
    } catch {
      return { state: 'unverified' };
    }
  }
  const ref = prUrl || (prNumber ? String(prNumber) : null);
  if (!ref) return { state: 'unverified' };
  const args = ['pr', 'view', String(ref), '--json', 'number,url,state,isDraft,title'];
  try {
    let raw;
    if (typeof opts.ghRunner === 'function') {
      const res = opts.ghRunner('gh', args);
      if (!res || (res.status ?? 1) !== 0) return { state: 'unverified' };
      raw = res.stdout;
    } else {
      raw = execFileSync('gh', args, {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 10000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    }
    const parsed = JSON.parse(String(raw || '{}'));
    const state = String(parsed.state || '').toUpperCase();
    if (!state) return { state: 'unverified' };
    return {
      state: state.toLowerCase(),
      isDraft: Boolean(parsed.isDraft),
      number: Number(parsed.number) || prNumber || null,
      url: parsed.url || prUrl || null,
      title: parsed.title || null,
    };
  } catch {
    return { state: 'unverified' };
  }
}

/**
 * Active changes that are not merged yet but are waiting for human review.
 * Only open non-draft PRs (or explicitly marked ready_for_review) are reported;
 * draft / in-progress changes stay quiet. Never throws and never blocks new.
 */
export function findReviewReadyChanges(repoRoot, { targetBranch = null, fetchPrState = null, ghRunner = null } = {}) {
  const changesRoot = path.join(openspecDir(repoRoot), 'changes');
  if (!exists(changesRoot)) return [];
  const targetRef = targetBranch || resolveDefaultBranch(repoRoot);
  const entries = fs.readdirSync(changesRoot, { withFileTypes: true });
  const results = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name === 'archive' || ent.name.startsWith('.')) continue;
    const slug = ent.name;
    if (isChangeMergedAndComplete(repoRoot, slug, targetRef)) continue;
    const meta = readActiveChangeMeta(repoRoot, slug);
    const status = String(meta.status || '').toLowerCase();
    if (status === 'archived') continue;
    const prUrl = meta.prUrl ? String(meta.prUrl) : null;
    const prNumber = parsePrNumber(prUrl, meta.prNumber);
    const explicitlyReady = status === 'ready_for_review' || meta.reviewReady === true || meta.reviewReady === 'true';
    if (!prUrl && !prNumber && !explicitlyReady) continue;

    let stateInfo = { state: explicitlyReady ? 'open' : 'unverified', isDraft: false, number: prNumber, url: prUrl };
    if (prUrl || prNumber) {
      stateInfo = {
        ...stateInfo,
        ...fetchPrReviewState(repoRoot, { prUrl, prNumber }, { fetchPrState, ghRunner }),
      };
    }
    const state = String(stateInfo.state || 'unverified').toLowerCase();
    if (state === 'merged') continue;
    if (state === 'open' && stateInfo.isDraft) continue;
    if (state === 'closed') {
      results.push({
        slug,
        state: 'closed',
        prNumber: stateInfo.number || prNumber,
        prUrl: stateInfo.url || prUrl,
        title: stateInfo.title || null,
        lastPrType: meta.lastPrType || null,
      });
      continue;
    }
    results.push({
      slug,
      state: state === 'open' ? 'open' : 'unverified',
      prNumber: stateInfo.number || prNumber,
      prUrl: stateInfo.url || prUrl,
      title: stateInfo.title || null,
      lastPrType: meta.lastPrType || null,
    });
  }
  return results.sort((a, b) => a.slug.localeCompare(b.slug));
}

export function formatReviewReadyReminders(reminders = [], { targetRef = 'target branch' } = {}) {
  if (!Array.isArray(reminders) || reminders.length === 0) return '';
  const lines = [
    `Awaiting review/merge (${reminders.length}, auto-archives after merge into ${targetRef}):`,
  ];
  for (const r of reminders) {
    const pr = r.prNumber ? `PR #${r.prNumber}` : (r.prUrl ? 'PR' : 'no PR');
    const url = r.prUrl ? `  ${r.prUrl}` : '';
    const note = r.state === 'unverified'
      ? '  (state unverified)'
      : r.state === 'closed'
        ? '  (closed unmerged — needs manual attention)'
        : '';
    lines.push(`  - ${r.slug}  ${pr}${url}${note}`);
  }
  return lines.join('\n');
}

function resolvePrReviewRounds(repoRoot, slug, opts = {}) {
  try {
    if (typeof opts.fetchPrRounds === 'function') {
      return opts.fetchPrRounds(slug, repoRoot) || null;
    }
    if (opts.syncPr === false) return null;

    const remoteUrl = git(['remote', 'get-url', 'origin'], repoRoot, { allowFail: true });
    if (!remoteUrl) return null;

    const raw = execFileSync(
      'gh',
      ['pr', 'list', '--search', slug, '--state', 'all', '--json', 'number,headRefName,body,comments,labels', '--limit', '10'],
      { cwd: repoRoot, encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const prs = JSON.parse(raw);
    if (!Array.isArray(prs) || prs.length === 0) return null;

    const pr = prs.find(
      (p) =>
        p.headRefName === slug ||
        String(p.headRefName || '').endsWith(`/${slug}`) ||
        String(p.body || '').includes(`\`${slug}\``),
    );
    if (!pr) return null;

    const comments = Array.isArray(pr.comments) ? pr.comments : [];
    const anchorRounds = comments
      .flatMap((c) => [...String(c.body || '').matchAll(/<!--\s*asdlc:review-round:(\d+)\s*-->/gi)].map((m) => Number(m[1])))
      .filter((n) => Number.isFinite(n) && n > 0);
    const aiReviewComments = comments.filter((c) => /##\s*🤖\s*AI Implementation Review/i.test(String(c.body || ''))).length;
    const reviewRounds = Math.max(
      anchorRounds.length > 0 ? Math.max(...anchorRounds) : 0,
      aiReviewComments,
    );
    const escalated =
      Array.isArray(pr.labels) &&
      pr.labels.some((l) => String(l.name || l).toLowerCase() === 'asdlc:needs-human-arbitration');

    if (reviewRounds === 0 && !escalated) return null;
    return { reviewRounds: reviewRounds || 1, escalated };
  } catch {
    return null;
  }
}

// Stage 7: Post-Merge Archive.
// Compacts openspec/changes/<slug> -> openspec/changes/archive/ and syncs living specs
// into openspec/specs/ WITHOUT polluting root README.md or routine AGENTS.md (zero merge-conflict hotspots).
export function archiveChange(changeId, opts = {}) {
  const repoRoot = requireRepo(opts);
  const slug = toChangeSlug(changeId);
  const cdir = changeDir(repoRoot, slug);
  if (!exists(cdir)) fail(`change '${slug}' not found`);

  const metaPath = path.join(cdir, '.openspec.yaml');
  if (exists(metaPath)) {
    try {
      const meta = readYaml(metaPath) ?? {};
      if (!meta.reviewRounds) {
        const prInfo = resolvePrReviewRounds(repoRoot, slug, opts);
        if (prInfo && (prInfo.reviewRounds > 0 || prInfo.escalated)) {
          if (prInfo.reviewRounds > 0) meta.reviewRounds = prInfo.reviewRounds;
          if (prInfo.escalated) meta.escalated = true;
          writeYaml(metaPath, meta);
        }
      }
    } catch { /* fail-open */ }
  }

  if (opts.openspec !== false) {
    const res = runOpenspec(['archive', slug, '--yes'], repoRoot);
    if (res.status === 0) {
      log.ok(`archived ${slug}: synced living specs -> openspec/specs/`);
    } else {
      compactChangeFallback(repoRoot, slug);
      log.ok(`archived ${slug} via native compaction -> openspec/specs/`);
    }
  } else {
    compactChangeFallback(repoRoot, slug);
    log.ok(`archived ${slug}: synced living specs -> openspec/specs/`);
  }

  // Conflict-free root governance rule:
  // Routine feature archives NEVER rewrite root README.md or AGENTS.md.
  // AGENTS.md is updated ONLY when explicitly requested via --agents or when constitutional paths changed.
  const shouldUpdateAgents = opts.agents === true || (opts.agents !== false && isConstitutionalChange(repoRoot, opts));
  if (shouldUpdateAgents) {
    refreshAgents(repoRoot, { systemStatus: true });
    log.ok('updated AGENTS.md (explicit --agents or constitutional governance change)');
  }

  if (opts.commit !== false) {
    const remoteUrl = git(['remote', 'get-url', 'origin'], repoRoot, { allowFail: true });
    const usePr = opts.archivePr !== false && Boolean(remoteUrl);
    const resolvedTarget = resolveArchiveTargetBranch(repoRoot, slug, opts.targetBranch ?? null);
    const baseBranch = stripOriginPrefix(resolvedTarget);
    const origBranch = (git(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot, { allowFail: true }) || '').trim();
    const archiveBranch = `chore/archive-${slug}`;

    let branched = false;
    if (usePr && origBranch && origBranch !== archiveBranch) {
      const startRef = git(['rev-parse', '--verify', `origin/${baseBranch}`], repoRoot, { allowFail: true })
        ? `origin/${baseBranch}`
        : baseBranch;
      const co = git(['checkout', '-B', archiveBranch, startRef], repoRoot, { allowFail: true });
      branched = co !== null;
      if (!branched) {
        log.warn(`could not switch to '${archiveBranch}' from '${startRef}'; committing archive locally`);
      }
    }

    const commit = commitArchiveChanges(repoRoot, [slug], {
      message: `chore(asdlc): archive ${slug}`,
      allowOnlyAllowlist: branched,
    });
    if (commit) {
      log.ok(`committed archive for ${slug} at ${commit.slice(0, 7)}`);
      if (branched) {
        const prRes = publishArchivePr(repoRoot, [slug], {
          baseBranch,
          commitSha: commit,
          archiveBranch,
          origBranch,
          ghRunner: opts.ghRunner,
        });
        if (prRes.merged) {
          log.ok(`archive PR merged into '${baseBranch}': ${prRes.prUrl}`);
        } else if (prRes.autoQueued) {
          log.ok(`archive PR opened with auto-merge enabled -> '${baseBranch}': ${prRes.prUrl}`);
        } else if (prRes.prUrl) {
          log.warn(`archive PR opened but auto-merge did not complete: ${prRes.prUrl}`);
          log.hint(`next: gh pr merge ${prRes.prUrl} --squash --delete-branch`);
        } else {
          log.warn(`archive branch '${archiveBranch}' created locally (PR step '${prRes.stage}' failed)`);
          log.hint(`next: git push -u origin ${archiveBranch} && gh pr create --base ${baseBranch} --head ${archiveBranch}`);
        }
        if (!prRes.merged && origBranch && origBranch !== 'HEAD' && origBranch !== archiveBranch) {
          git(['checkout', origBranch], repoRoot, { allowFail: true });
        }
      }
    }
  }

  // Refresh derived AST knowledge graph cache AFTER the archive commit so
  // .asdlc_ref binds to the new HEAD (gitignored, no merge conflicts).
  if (opts.graph !== false) {
    try {
      const g = ensureFreshGraph(repoRoot);
      if (g.status === 'missing' || g.status === 'stale') {
        log.ok(`rebuilt knowledge graph (graphify ${g.status} -> fresh)`);
      }
    } catch (err) {
      log.warn(`knowledge graph refresh skipped: ${err.message}`);
    }
  }

  recordEvent('lifecycle.transition', {
    stage: 'archive',
    change: slug,
    toState: 'ARCHIVED',
  }, { repoRoot });

  log.ok(`archive complete for ${slug}`);
  return 0;
}

export function isChangeMergedAndComplete(repoRoot, slug, targetRef = 'HEAD') {
  // First ensure targetRef has tracked files for this change
  const trackedOnTarget = git(['ls-tree', '-r', '--name-only', targetRef, `openspec/changes/${slug}`], repoRoot, { allowFail: true }) ?? '';
  if (!trackedOnTarget.trim()) return false;

  // A change is only completed if implementation tasks were generated, completed, and checked off on targetRef.
  // We read tasks.md directly from targetRef (via git show) to isolate against local working-tree leakage
  // (e.g. running archive --merged while checked out on a dirty or unmerged feature branch).
  const tasksGitPath = `${targetRef}:openspec/changes/${slug}/tasks.md`;
  const tasksTextOnTarget = git(['show', tasksGitPath], repoRoot, { allowFail: true });
  if (!tasksTextOnTarget) return false;

  const checked = (tasksTextOnTarget.match(/^\s*-\s+\[x\]/gim) ?? []).length;
  const unchecked = (tasksTextOnTarget.match(/^\s*-\s+\[\s\]/gm) ?? []).length;
  return checked > 0 && unchecked === 0;
}

/**
 * Post-merge batch compaction (`asdlc archive --merged`):
 * Archives all completed changes already merged on targetRef in a single L0 maintenance pass,
 * eliminating per-feature 3rd PR overhead.
 */
export function archiveMergedChanges(opts = {}) {
  const repoRoot = requireRepo(opts);
  const changesRoot = path.join(openspecDir(repoRoot), 'changes');
  if (!exists(changesRoot)) {
    log.info('No openspec/changes directory found.');
    return 0;
  }

  const targetRef = opts.targetBranch ?? resolveDefaultBranch(repoRoot);
  const mergedSlugs = findMergedUnarchivedChanges(repoRoot, { targetBranch: targetRef });
  if (mergedSlugs.length === 0) {
    log.info('No completed merged changes pending archive.');
    return 0;
  }

  for (const slug of mergedSlugs) {
    archiveChange(slug, { ...opts, graph: false, agents: false, commit: false });
  }
  if (opts.agents === true) {
    refreshAgents(repoRoot, { systemStatus: true });
  }

  if (opts.commit !== false) {
    const remoteUrl = git(['remote', 'get-url', 'origin'], repoRoot, { allowFail: true });
    const usePr = opts.archivePr !== false && Boolean(remoteUrl);
    const baseBranch = stripOriginPrefix(targetRef);
    const origBranch = (git(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot, { allowFail: true }) || '').trim();
    const archiveBranch = mergedSlugs.length === 1
      ? `chore/archive-${mergedSlugs[0]}`
      : `chore/archive-batch-${Date.now().toString(36)}`;

    let branched = false;
    if (usePr && origBranch && origBranch !== archiveBranch) {
      const startRef = git(['rev-parse', '--verify', `origin/${baseBranch}`], repoRoot, { allowFail: true })
        ? `origin/${baseBranch}`
        : baseBranch;
      const co = git(['checkout', '-B', archiveBranch, startRef], repoRoot, { allowFail: true });
      branched = co !== null;
    }

    const commit = commitArchiveChanges(repoRoot, mergedSlugs, { allowOnlyAllowlist: branched });
    if (commit) {
      log.ok(`committed archive changes at ${commit.slice(0, 7)}`);
      if (branched) {
        const prRes = publishArchivePr(repoRoot, mergedSlugs, {
          baseBranch,
          commitSha: commit,
          archiveBranch,
          origBranch,
          ghRunner: opts.ghRunner,
        });
        if (prRes.merged) {
          log.ok(`archive PR merged into '${baseBranch}': ${prRes.prUrl}`);
        } else if (prRes.autoQueued) {
          log.ok(`archive PR opened with auto-merge enabled -> '${baseBranch}': ${prRes.prUrl}`);
        } else if (prRes.prUrl) {
          log.warn(`archive PR opened but auto-merge did not complete: ${prRes.prUrl}`);
          log.hint(`next: gh pr merge ${prRes.prUrl} --squash --delete-branch`);
        } else {
          log.warn(`archive branch '${archiveBranch}' created locally (PR step '${prRes.stage}' failed)`);
        }
        if (!prRes.merged && origBranch && origBranch !== 'HEAD' && origBranch !== archiveBranch) {
          git(['checkout', origBranch], repoRoot, { allowFail: true });
        }
      }
    }
  }

  if (opts.graph !== false) {
    try {
      const g = ensureFreshGraph(repoRoot);
      if (g.status === 'missing' || g.status === 'stale') {
        log.ok(`rebuilt knowledge graph (graphify ${g.status} -> fresh)`);
      }
    } catch { /* ignore */ }
  }

  log.ok(`batch archived ${mergedSlugs.length} merged change(s): ${mergedSlugs.join(', ')}`);
  return 0;
}

export function register(program) {
  program
    .command('archive [changeId]')
    .description('post-merge compaction: archive completed change(s) and sync living specs to openspec/specs/')
    .option('--merged', 'batch-archive all completed changes merged on target branch')
    .option('--target-branch <ref>', 'target branch ref to check merge completion (default: resolved base branch)')
    .option('--repo-root <path>')
    .option('--agents', 'explicitly refresh AGENTS.md')
    .option('--no-agents', 'skip updating AGENTS.md (default for non-constitutional changes)')
    .option('--no-graph', 'skip rebuilding knowledge graph')
    .option('--no-commit', 'leave archive output uncommitted (debug only)')
    .option('--no-archive-pr', 'commit archive locally instead of opening an auto-merge archive PR')
    .option('--no-openspec', 'use native compaction without invoking openspec archive')
    .action((changeId, opts) => {
      if (opts.merged) {
        process.exitCode = archiveMergedChanges(opts);
        return;
      }
      if (!changeId) {
        fail('specify <changeId> or pass --merged to batch-archive merged changes');
      }
      const repoRoot = requireRepo(opts);
      const slug = toChangeSlug(changeId);
      const targetRef = resolveArchiveTargetBranch(repoRoot, slug, opts.targetBranch ?? null);
      if (!isChangeMergedAndComplete(repoRoot, slug, targetRef)) {
        fail(`cannot archive '${slug}': not merged and complete on '${targetRef}'`, {
          code: 'ARCHIVE_NOT_MERGED',
          hint: `Merge the change into '${targetRef}' first; open or unmerged changes must stay active.`,
        });
      }
      process.exitCode = archiveChange(changeId, { ...opts, targetBranch: targetRef });
    });
}
