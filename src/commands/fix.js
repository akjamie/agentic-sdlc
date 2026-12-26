import path from 'node:path';
import { Option } from 'commander';
import { exists, readText, listDir } from '../lib/fs.js';
import { changeDir } from '../lib/paths.js';
import { requireRepo, toChangeSlug } from '../lib/cliutil.js';
import { fail, AsdlcError } from '../lib/errors.js';
import { log } from '../lib/log.js';
import { createForgeAdapter } from '../lib/forge/index.js';
import { syncSpecFromPr } from './new.js';
import { executeApply } from './apply.js';

const SPEC_LABELS = new Set(['asdlc:spec-review', 'asdlc:needs-grill']);
const IMPL_LABELS = new Set(['asdlc:impl-review']);

/**
 * Normalize a PR reference: "57", "#57", "!57", or a GitHub/GitLab PR URL.
 */
export function parsePrRef(input) {
  const raw = String(input ?? '').trim();
  const urlMatch = raw.match(/\/(?:pull|merge_requests)\/(\d+)(?:$|[/?#])/i);
  const num = urlMatch ? urlMatch[1] : raw.replace(/^[#!]/, '');
  if (!/^\d+$/.test(num) || Number(num) <= 0) {
    fail(`Invalid PR reference '${input}': expected a PR number, #N, or PR URL`, {
      code: 'INVALID_PR_REF',
      hint: 'Run `asdlc fix <PR>` (for example: `asdlc fix 57`).',
    });
  }
  return String(Number(num));
}

function prNumberFromUrl(url) {
  const m = String(url || '').match(/\/(?:pull|merge_requests)\/(\d+)(?:$|[/?#])/i);
  return m ? Number(m[1]) : null;
}

function readChangeMeta(repoRoot, slug) {
  const metaPath = path.join(changeDir(repoRoot, slug), '.openspec.yaml');
  if (!exists(metaPath)) return null;
  const text = readText(metaPath);
  const pick = (key) => {
    const m = text.match(new RegExp(`^\\s*${key}:\\s*['"]?([^\\s'"]*)['"]?\\s*$`, 'm'));
    return m && m[1] ? m[1] : null;
  };
  return {
    status: pick('status'),
    specSha: pick('specSha'),
    prUrl: pick('prUrl'),
    prNumber: pick('prNumber'),
    lastPrType: pick('lastPrType'),
    targetBranch: pick('targetBranch'),
  };
}

function listActiveSlugs(repoRoot) {
  const changesRoot = path.join(repoRoot, 'openspec', 'changes');
  if (!exists(changesRoot)) return [];
  return listDir(changesRoot)
    .filter((e) => e.isDirectory() && e.name !== 'archive')
    .map((e) => e.name)
    .sort();
}

function findChangesByPr(repoRoot, prRef) {
  const changesRoot = path.join(repoRoot, 'openspec', 'changes');
  if (!exists(changesRoot)) return [];
  const target = String(Number(prRef));
  const matches = [];
  for (const entry of listDir(changesRoot)) {
    if (!entry.isDirectory() || entry.name === 'archive') continue;
    const meta = readChangeMeta(repoRoot, entry.name);
    if (!meta) continue;
    const num = meta.prNumber
      ? String(Number(meta.prNumber))
      : String(prNumberFromUrl(meta.prUrl) ?? '');
    if (num && num === target) matches.push({ slug: entry.name, meta });
  }
  return matches;
}

function slugFromBranch(branch) {
  const b = String(branch || '').trim();
  if (!b) return null;
  let m = b.match(/^asdlc\/int\/([^/]+)\//i);
  if (m) return toChangeSlug(m[1]);
  m = b.match(/^(?:spec|impl|feat|feature|fix|change)\/(.+)$/i);
  if (m) return toChangeSlug(m[1].replace(/\/+$/, ''));
  return null;
}

function slugFromTitle(title) {
  const m = String(title || '').match(/^(?:draft:\s*)?(?:spec|impl)\(([^)]+)\)/i);
  return m ? toChangeSlug(m[1].trim()) : null;
}

function detectTypeFromSignals({ fetched, meta, prRef }) {
  const rawLabels = Array.isArray(fetched?.labels) ? fetched.labels : [];
  const labels = rawLabels
    .map((l) => String(typeof l === 'string' ? l : l?.name || '').toLowerCase())
    .filter(Boolean);
  if (labels.some((l) => SPEC_LABELS.has(l))) return { type: 'spec', source: 'label' };
  if (labels.some((l) => IMPL_LABELS.has(l))) return { type: 'impl', source: 'label' };
  if (labels.includes('impl')) return { type: 'impl', source: 'label' };
  if (labels.includes('spec')) return { type: 'spec', source: 'label' };

  const title = String(fetched?.title || '');
  if (/^(?:draft:\s*)?impl\(/i.test(title)) return { type: 'impl', source: 'title' };
  if (/^(?:draft:\s*)?spec\(/i.test(title)) return { type: 'spec', source: 'title' };

  const head = String(fetched?.headRefName || '');
  if (/^spec\//i.test(head)) return { type: 'spec', source: 'branch' };
  if (/^(?:impl|asdlc\/int)\//i.test(head)) return { type: 'impl', source: 'branch' };

  const metaType = String(meta?.lastPrType || '').toLowerCase();
  if (metaType === 'spec' || metaType === 'impl') {
    const metaNum = meta.prNumber
      ? String(Number(meta.prNumber))
      : String(prNumberFromUrl(meta.prUrl) ?? '');
    if (!metaNum || metaNum === String(Number(prRef))) return { type: metaType, source: 'metadata' };
  }

  if (meta) {
    if (meta.status === 'ready_for_impl' || meta.specSha) return { type: 'impl', source: 'change-state' };
    return { type: 'spec', source: 'change-state' };
  }
  return null;
}

/**
 * Resolve the change slug and PR type from a fetched PR. In strict mode both
 * must be determinable; non-strict mode is used for best-effort merged/closed
 * hints and never throws for missing signals.
 */
export function resolvePrContext({ repoRoot, prRef, fetched, opts = {}, strict = true }) {
  const sources = [];
  let slug = null;

  if (opts.change) {
    slug = toChangeSlug(opts.change);
    sources.push('--change');
  }

  if (!slug) {
    const matches = findChangesByPr(repoRoot, prRef);
    if (matches.length === 1) {
      slug = matches[0].slug;
      sources.push('metadata');
    } else if (matches.length > 1 && strict) {
      fail(`PR #${prRef} matches multiple active changes: ${matches.map((m) => m.slug).join(', ')}`, {
        code: 'PR_CHANGE_AMBIGUOUS',
        hint: 'Pass `--change <ID>` to choose the target change.',
      });
    }
  }

  if (!slug) {
    const fromBranch = slugFromBranch(fetched?.headRefName);
    if (fromBranch) {
      slug = fromBranch;
      sources.push('branch');
    }
  }
  if (!slug) {
    const fromTitle = slugFromTitle(fetched?.title);
    if (fromTitle) {
      slug = fromTitle;
      sources.push('title');
    }
  }

  if (!slug && strict) {
    const active = listActiveSlugs(repoRoot);
    const hint = active.length > 0
      ? `Pass \`--change <ID>\` (active: ${active.slice(0, 8).join(', ')}${active.length > 8 ? ', ...' : ''}).`
      : 'Pass `--change <ID>` or run from the PR head branch.';
    fail(`Could not resolve the change ID for PR #${prRef}`, {
      code: 'PR_CHANGE_UNRESOLVED',
      hint,
    });
  }

  let meta = slug ? readChangeMeta(repoRoot, slug) : null;

  let type = null;
  let typeSource = null;
  if (opts.type) {
    const explicit = String(opts.type).toLowerCase();
    if (explicit !== 'spec' && explicit !== 'impl') {
      fail(`Invalid --type '${opts.type}': expected 'spec' or 'impl'`, {
        code: 'INVALID_ARGS',
        hint: 'Run `asdlc fix <PR> --type spec` or `asdlc fix <PR> --type impl`.',
      });
    }
    type = explicit;
    typeSource = '--type';
  }
  if (!type) {
    const detected = detectTypeFromSignals({ fetched, meta, prRef });
    if (detected) {
      type = detected.type;
      typeSource = detected.source;
    }
  }
  if (!type && strict) {
    fail(`Could not determine whether PR #${prRef} is a Spec PR or an Implementation PR`, {
      code: 'PR_TYPE_UNRESOLVED',
      hint: 'Pass `--type spec` or `--type impl` (or ensure the PR carries asdlc labels/title/branch).',
    });
  }
  if (slug && !meta) meta = readChangeMeta(repoRoot, slug);
  return { slug, type, meta, sources: [...sources, ...(typeSource ? [typeSource] : [])] };
}

/**
 * Canonical entry point for addressing review comments on any PR:
 * - Spec PR -> spec auto-fix flow (`syncSpecFromPr`)
 * - Implementation PR -> impl review-fix loop (`executeApply --from-pr`)
 * PR type and change ID are auto-detected from PR metadata/title/branch.
 */
export async function fixPr(prInput, opts = {}) {
  const repoRoot = requireRepo(opts);
  const prRef = parsePrRef(prInput);
  const forge = opts.forge || createForgeAdapter({ repoRoot });

  let fetched = opts.prContext || null;
  if (!fetched) {
    try {
      fetched = await forge.fetchThreads({ pr: prRef });
    } catch (err) {
      if (err instanceof AsdlcError && err.code === 'PR_FETCH_FAILED') throw err;
      throw new AsdlcError(`Failed to fetch PR #${prRef}: ${err?.message || err}`, {
        code: 'PR_FETCH_FAILED',
        exitCode: 1,
      });
    }
  }

  if (!opts.json && !opts.quiet) {
    for (const w of fetched?.warnings || []) log.warn(w);
  }

  const prState = String(fetched?.state || '').toUpperCase();
  const baseBranch = String(fetched?.baseRefName || 'main').replace(/^origin\//, '');

  if (prState === 'MERGED' || fetched?.mergedAt) {
    const hintCtx = resolvePrContext({ repoRoot, prRef, fetched, opts, strict: false });
    const slug = hintCtx?.slug || null;
    const type = hintCtx?.type || null;
    const checkoutHint = `git fetch origin && git checkout ${baseBranch} && git pull --ff-only`;
    let hint;
    if (type === 'impl' && slug) {
      hint = `Run \`${checkoutHint}\`, then \`asdlc archive ${slug}\` (or \`asdlc status ${slug}\`).`;
    } else if (slug) {
      hint = `Run \`${checkoutHint}\`, then \`asdlc approve ${slug}\`.`;
    } else {
      hint = `Run \`${checkoutHint}\`, then \`asdlc approve <ID>\` (Spec PR) or \`asdlc archive <ID>\` (Implementation PR).`;
    }
    fail(`PR #${prRef} is already merged; refusing to fix review comments on a merged PR`, {
      code: 'PR_ALREADY_MERGED',
      hint,
    });
  }
  if (prState === 'CLOSED') {
    fail(`PR #${prRef} is closed without merge; refusing to fix review comments on a closed PR`, {
      code: 'PR_CLOSED',
      hint: `Reopen PR #${prRef} or start a new change; closed unmerged PRs cannot be amended.`,
    });
  }

  const { slug, type, sources } = resolvePrContext({ repoRoot, prRef, fetched, opts, strict: true });

  if (!exists(changeDir(repoRoot, slug))) {
    fail(`change '${slug}' not found locally for PR #${prRef}`, {
      code: 'CHANGE_NOT_FOUND',
      hint: fetched?.headRefName
        ? `Check out the PR head branch (\`git checkout ${fetched.headRefName} && git pull --ff-only\`) or pass \`--change <ID>\`.`
        : 'Pass `--change <ID>` or check out the PR head branch.',
    });
  }

  if (opts.resolveThread && type === 'spec') {
    fail(`PR #${prRef} is a Spec PR; --resolve-thread is only supported for Implementation PRs`, {
      code: 'RESOLVE_THREAD_IMPL_ONLY',
      hint: `Run \`asdlc fix ${prRef}\` to address spec review comments, or omit --resolve-thread.`,
    });
  }

  if (!opts.json && !opts.quiet) {
    const kind = type === 'spec' ? 'Spec' : 'Implementation';
    log.step(`[PR #${prRef}] ${kind} PR -> change '${slug}'${sources.length ? ` (${sources.join(', ')})` : ''}`);
  }

  const previewOnly = Boolean(opts.dryRun || opts.fix === false || opts.noFix);
  const prContext = {
    ...fetched,
    reviewThreads: fetched.reviewThreads || fetched.threads || [],
    threads: fetched.threads || fetched.reviewThreads || [],
    warnings: [],
  };

  if (type === 'spec') {
    const specOpts = { ...opts, repoRoot, fromPr: prRef, forge, prContext };
    if (previewOnly) {
      specOpts.dryRun = true;
      specOpts.fix = false;
    }
    return await syncSpecFromPr(slug, specOpts);
  }

  const implOpts = { ...opts, repoRoot, fromPr: prRef, forge, prContext, includeAdvisory: true };
  if (previewOnly) {
    implOpts.dryRun = true;
    implOpts.fix = false;
    implOpts.noFix = true;
  }
  return await executeApply(slug, implOpts);
}

export function register(program) {
  const hidden = (flags, description) => new Option(flags, description).hideHelp();
  program
    .command('fix <pr>')
    .description('address review comments on any open PR (auto-detects Spec vs Implementation PR and change ID)')
    .option('--dry-run', 'triage/print findings only; no file changes, harness, or remote mutations')
    .option('--json', 'output machine-readable triage JSON')
    .option('--change <id>', 'explicit change ID (default: auto-resolved from the PR)')
    .option('--verbose', 'expand detailed output')
    // Advanced/escape-hatch controls stay available but hidden so the common
    // surface remains one command + preview/JSON. Prefer legacy `new/apply --from-pr`
    // flags when you need explicit harness/thread-resolution control.
    .addOption(hidden('--type <type>', 'override PR type detection: spec | impl'))
    .addOption(hidden('--fix', 'force harness auto-fix even in agent/read-only contexts'))
    .addOption(hidden('--no-fix', 'alias for --dry-run: triage/print findings only'))
    .addOption(hidden('--resolve-thread <threadId>', 'reply and resolve an Implementation PR review thread'))
    .addOption(hidden('--commit <sha>', 'commit SHA to cite when resolving a review thread'))
    .addOption(hidden('--reply <text>', 'reply summary when resolving a review thread'))
    .addOption(hidden('--dispute <reason>', 'mark thread as spec-conflict (forbids auto-resolve and attaches human arbitration label)'))
    .addOption(hidden('--harness <name>', 'harness adapter for auto-fix (default: opencode)'))
    .addOption(hidden('--model <model>', 'override harness model'))
    .addOption(hidden('--review-harness <name>', 'override CLI harness for independent review'))
    .addOption(hidden('--review-model <model>', 'override review model'))
    .addOption(hidden('--runner-mode <mode>', 'runner mode context for Implementation PR fix (guided | goal)'))
    .addOption(hidden('--quiet', 'suppress non-essential output'))
    .addOption(hidden('--agent', 'internal agent runtime marker'))
    .addOption(hidden('--repo-root <path>', 'repository root'))
    .action(async (pr, opts) => {
      process.exitCode = await fixPr(pr, opts);
    });
}
