import path from 'node:path';
import fs from 'node:fs';
import { requireRepo, toChangeSlug, jsonOut } from '../lib/cliutil.js';
import { resolveDefaultBranch, git } from '../lib/git.js';
import { resolveHarnessConfig } from '../lib/config.js';
import { invokeReviewSession } from '../run/harness.js';
import { createForgeAdapter } from '../lib/forge/index.js';
import { fail } from '../lib/errors.js';
import { log } from '../lib/log.js';
import { resolveIntegrationBranch } from './apply/metadata-sync.js';

function parsePrNumber(raw) {
  const s = String(raw || '').trim();
  const numMatch = s.match(/^#?(\d+)$/);
  if (numMatch) return numMatch[1];
  const urlMatch = s.match(/\/(?:pull|merge_requests)\/(\d+)/i);
  if (urlMatch) return urlMatch[1];
  return null;
}

export async function runReviewCommand(target, opts = {}) {
  const repoRoot = requireRepo(opts);
  const prRef = parsePrNumber(target);
  const hCfg = resolveHarnessConfig({
    repoRoot,
    cliHarness: opts.reviewHarness || opts.harness,
    cliReviewHarness: opts.reviewHarness || opts.harness,
    cliModel: opts.model,
    cliReviewModel: opts.model,
  });
  const baseRef = opts.base || resolveDefaultBranch(repoRoot);
  const runId = `review-${Date.now()}`;

  let slug = null;
  let reviewRef = null;
  let effectiveBaseRef = baseRef;
  let cleanup = null;
  let effectiveRoot = repoRoot;

  if (prRef) {
    const forge = opts.forge || createForgeAdapter({ repoRoot });
    const pr = await forge.fetchThreads({ pr: prRef });
    if (!pr || !pr.headRefName) {
      fail(`Could not resolve head branch for PR #${prRef}`, { code: 'PR_FETCH_FAILED' });
    }
    const slugMatch = pr.headRefName.match(/asdlc\/int\/([^/]+)\//);
    slug = opts.change ? toChangeSlug(opts.change) : (slugMatch ? slugMatch[1] : `pr-${prRef}`);
    if (!opts.base && pr.baseRefName) {
      effectiveBaseRef = pr.baseRefName;
    }
    git(['fetch', 'origin', pr.headRefName], repoRoot, { allowFail: true });
    reviewRef = pr.headRefOid && git(['cat-file', '-e', `${pr.headRefOid}^{commit}`], repoRoot, { allowFail: true }) !== null
      ? pr.headRefOid
      : `origin/${pr.headRefName}`;
    if (!opts.json && !opts.quiet) {
      log.step(`[PR #${prRef}] Reviewing '${pr.headRefName}' via ${hCfg.reviewHarness} (${hCfg.reviewModel || 'default'})...`);
    }
  } else {
    slug = toChangeSlug(target);
    const resolved = resolveIntegrationBranch(repoRoot, slug);
    const currentBranch = (git(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot, { allowFail: true }) || '').trim();
    if (resolved) {
      reviewRef = resolved.ref;
      if (currentBranch !== resolved.branch && !opts.json && !opts.quiet) {
        log.step(`[${slug}] Using integration branch '${resolved.branch}' (current branch '${currentBranch || 'detached'}' left untouched)`);
      }
    } else {
      reviewRef = 'HEAD';
    }
    if (!opts.json && !opts.quiet) {
      log.step(`[${slug}] Running independent review via ${hCfg.reviewHarness} (${hCfg.reviewModel || 'default'})...`);
    }
  }

  try {
    const result = await invokeReviewSession({
      harness: hCfg.reviewHarness,
      model: hCfg.reviewModel,
      repoRoot: effectiveRoot,
      slug,
      runId,
      integrationBranch: reviewRef,
      baseRef: effectiveBaseRef,
      adapterOverride: opts.adapterOverride || null,
    });
    if (opts.json) {
      jsonOut({ target, slug, branch: reviewRef, ...result });
    } else {
      const tag = prRef ? `[PR #${prRef}]` : `[${slug}]`;
      if (result.verdict === 'APPROVE') {
        log.ok(`${tag} Review verdict: APPROVE${result.skipped ? ' (cached)' : ''} (${String(result.headSha || '').slice(0, 8)})`);
      } else {
        log.warn(`${tag} Review verdict: ${result.verdict || 'UNKNOWN'} (${String(result.headSha || '').slice(0, 8)})`);
        if (opts.verbose && result.text) {
          process.stdout.write(`${result.text}\n`);
        }
        const relLog = path.join('.sdd', 'changes', slug, 'runs', runId, 'independent-review.log');
        const absLog = path.join(repoRoot, relLog);
        if (fs.existsSync(absLog)) {
          log.hint(`log: ${relLog}`);
        }
        const nextCmd = prRef ? `asdlc fix ${prRef}` : `asdlc apply ${slug}`;
        const verboseHint = opts.verbose ? '' : ' (or re-run with --verbose to print full findings)';
        log.hint(`next: run \`${nextCmd}\` to auto-fix and re-review${verboseHint}`);
      }
    }
    return result.verdict === 'APPROVE' ? 0 : 1;
  } finally {
    if (cleanup) cleanup();
  }
}

export function register(program) {
  program
    .command('review <target>')
    .description('run standalone read-only independent AI review for a change ID or PR')
    .option('--change <id>', 'explicit change ID when reviewing a PR')
    .option('--base <ref>', 'base branch/ref to diff against')
    .option('--harness <name>', 'review harness (agy, opencode, claude, codex)')
    .option('--model <name>', 'review model override')
    .option('--json', 'emit machine-readable JSON output')
    .option('--verbose', 'print full review output')
    .action(async (target, opts) => {
      const code = await runReviewCommand(target, opts);
      process.exitCode = code;
    });
}
