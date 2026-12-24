import fs from 'node:fs';
import path from 'node:path';
import { git } from '../../lib/git.js';
import { fail } from '../../lib/errors.js';
import { log } from '../../lib/log.js';
import { isScopeWithinEnvelope } from '../../run/tasks-schema.js';

/**
 * PR comment fixes are implementation/test fixes only. Any edits under
 * `openspec/` (specs, proposal, tasks.md projection, .openspec.yaml, risk
 * metadata) are out of scope and can corrupt task evidence/verification gates.
 * Restore that whole tree to the pre-fix commit after the fixer runs.
 */
export function restoreProtectedPrFixPaths({ repoRoot, preFixHead }) {
  const split = (out) => String(out || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const ancestorCheck = git(['merge-base', '--is-ancestor', preFixHead, 'HEAD'], repoRoot, { allowFail: true });
  if (ancestorCheck === null) {
    fail(`Cannot restore protected openspec/ paths: pre-fix commit ${String(preFixHead).slice(0, 8)} is not an ancestor of current HEAD`, {
      code: 'PR_FIX_HEAD_DIVERGED',
      hint: 'The checkout branch/commit changed during PR auto-fix. Re-run `asdlc go --from-pr` from the PR head branch.',
    });
  }
  const committed = split(git(['diff', '--name-only', preFixHead, '--', 'openspec'], repoRoot, { allowFail: true }));
  const untracked = split(git(['ls-files', '--others', '--exclude-standard', '--', 'openspec'], repoRoot, { allowFail: true }));
  const changed = [...new Set([...committed, ...untracked])];
  if (changed.length === 0) return { restored: [] };

  const rmResult = git(['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', 'openspec'], repoRoot, { allowFail: true });
  if (rmResult === null) {
    fail('Failed to reset protected openspec/ paths from the index', {
      code: 'PR_FIX_RESTORE_FAILED',
      hint: 'Ensure no other git process is holding the index lock, then re-run.',
    });
  }
  const checkoutResult = git(['checkout', preFixHead, '--', 'openspec'], repoRoot, { allowFail: true });
  if (checkoutResult === null) {
    fail(`Failed to restore protected openspec/ paths from ${String(preFixHead).slice(0, 8)}`, {
      code: 'PR_FIX_RESTORE_FAILED',
      hint: 'Restore the working tree and re-run from the PR head branch.',
    });
  }
  const leftover = split(git(['ls-files', '--others', '--exclude-standard', '--', 'openspec'], repoRoot, { allowFail: true }));
  for (const rel of leftover) {
    try { fs.rmSync(path.join(repoRoot, rel), { force: true }); } catch { /* ignore */ }
  }
  const verifyDiff = git(['diff', '--name-only', preFixHead, '--', 'openspec'], repoRoot, { allowFail: true });
  const verifyUntracked = split(git(['ls-files', '--others', '--exclude-standard', '--', 'openspec'], repoRoot, { allowFail: true }));
  if (verifyDiff === null || verifyDiff.trim() || verifyUntracked.length > 0) {
    fail('Protected openspec/ paths still differ from the pre-fix baseline after restore', {
      code: 'PR_FIX_RESTORE_FAILED',
      hint: 'Aborting before committing to avoid corrupting spec history.',
    });
  }
  return { restored: changed };
}

export function loadPrCommitMessages(repoRoot, branch, emitWarn) {
  let raw = git(['log', `${branch}..HEAD`, '--format=%B'], repoRoot, { allowFail: true });
  if (raw === null) {
    emitWarn(`commit range '${branch}..HEAD' unavailable; falling back to last 20 commits`);
    raw = git(['log', '-n', '20', '--format=%B'], repoRoot, { allowFail: true }) || '';
  }
  return raw.split(/\r?\n\r?\n/).filter(Boolean);
}

/**
 * Compact plain-text snippet for CLI log lines (strips markdown clutter and
 * truncates cleanly on a word boundary instead of slicing mid-word).
 */
export function formatFindingSnippet(body, maxLen = 96) {
  const plain = String(body || '')
    .replace(/\*\*|__|`/g, '')
    .replace(/^[\s\-*#]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= maxLen) return plain;
  const cut = plain.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > maxLen * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

export function formatTriageSummaryLine({ prRef, triage, advisoryCount, deferredAdvisoryCount, includeAdvisory }) {
  const parts = [];
  if (triage.actionableThreads.length > 0) parts.push(`${triage.actionableThreads.length} actionable`);
  if (triage.questionThreads.length > 0) parts.push(`${triage.questionThreads.length} question`);
  if (triage.suggestionThreads.length > 0) parts.push(`${triage.suggestionThreads.length} suggestion`);
  if ((triage.topComments?.length || 0) > 0) parts.push(`${triage.topComments.length} comment`);
  if (advisoryCount > 0) {
    if (includeAdvisory && deferredAdvisoryCount > 0) {
      const fixableCount = Math.max(0, advisoryCount - deferredAdvisoryCount);
      parts.push(`${advisoryCount} advisory (${fixableCount} to fix, ${deferredAdvisoryCount} deferred)`);
    } else if (deferredAdvisoryCount > 0) {
      parts.push(`${advisoryCount} advisory (${deferredAdvisoryCount} deferred)`);
    } else {
      parts.push(`${advisoryCount} advisory`);
    }
  }
  const summary = parts.length > 0 ? parts.join(', ') : 'no open feedback';
  return `[PR #${prRef}] Round ${triage.round}/${triage.maxRounds}: ${summary}`;
}

export function printTriageThreads(triage, prRef, { verbose = false, showManualHint = true } = {}) {
  const sections = [
    ['SUGGESTION_BLOCK', triage.suggestionThreads],
    ['ACTION_REQUIRED', triage.actionableThreads],
    ['INFORMATIONAL_QUESTION', triage.questionThreads],
  ];
  const maxPerSection = verbose ? Infinity : 5;
  for (const [label, threads] of sections) {
    if (!Array.isArray(threads) || threads.length === 0) continue;
    const shown = threads.slice(0, maxPerSection);
    for (const t of shown) {
      const loc = t.path ? `${t.path}${t.line ? `:${t.line}` : ''}` : 'PR';
      const snippet = formatFindingSnippet(t.latestBody || t.body || '', verbose ? 160 : 100);
      log.info(`  [${label}] ${t.id || 'n/a'} (${loc}) @${t.latestAuthor || 'reviewer'}: ${snippet}`);
    }
    if (threads.length > shown.length) {
      log.info(`  … +${threads.length - shown.length} more ${label} thread(s) (run with --verbose to list all)`);
    }
  }
  if (showManualHint && triage.unaddressedCount > 0) {
    log.info(`  -> After fixing & committing with '(ref: #<threadId>)', resolve via: asdlc fix ${prRef} --resolve-thread <threadId>`);
  }
}

function isReferencedPathInEnvelope(refPath, impactPaths) {
  const norm = String(refPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm) return true;
  if (isScopeWithinEnvelope(norm, impactPaths)) return true;
  // Reviewers often cite package-relative paths (e.g. `src/index.ts`) while
  // proposal.md Impact.paths declares `packages/bot/src/index.ts`.
  if (norm.includes('/')) {
    return impactPaths.some((entry) => {
      const e = String(entry || '').replace(/\\/g, '/').replace(/^\.\//, '');
      return !/[*?[\]]/.test(e) && e.endsWith(`/${norm}`);
    });
  }
  return false;
}

/**
 * Partition advisory review findings into in-envelope (fixable now) and
 * out-of-envelope (deferred until spec/Impact is amended). No project-specific
 * paths are hardcoded; the envelope comes from the change's proposal.md.
 */
export function partitionAdvisoryByImpact({ triage, impactPaths = null }) {
  const findings = (triage?.advisoryFindings || []).map((f) => {
    const paths = Array.isArray(f.paths) ? f.paths : [];
    const outOfEnvelopePaths = Array.isArray(impactPaths) && impactPaths.length > 0
      ? paths.filter((p) => !isReferencedPathInEnvelope(p, impactPaths))
      : [];
    return { ...f, paths, outOfEnvelopePaths, fixable: outOfEnvelopePaths.length === 0 };
  });
  if (triage) triage.advisoryFindings = findings;
  const deferredAdvisory = findings.filter((f) => !f.fixable);
  const inScope = findings.filter((f) => f.fixable);
  const authorByComment = new Map((triage?.advisoryComments || []).map((c) => [c.id, c.author || '']));
  const groups = new Map();
  for (const f of inScope) {
    if (!groups.has(f.commentId)) groups.set(f.commentId, []);
    groups.get(f.commentId).push(f);
  }
  const inScopeAdvisoryComments = [...groups.entries()].map(([commentId, list]) => {
    const formatted = list
      .map((f, idx) => `${idx + 1}. [${f.severity}] ${f.body}`)
      .join('\n\n');
    return {
      id: commentId,
      author: authorByComment.get(commentId) || '',
      body: formatted,
      isIssueComment: true,
      advisoryOnly: true,
      findings: list,
      classification: {
        category: 'A',
        intent: 'ACTION_REQUIRED',
        actionable: true,
        requiresCodeOrSpecEdit: true,
        suggestedText: null,
        path: null,
        line: null,
        body: formatted,
      },
    };
  });
  return { deferredAdvisory, inScopeAdvisoryComments };
}

export const NON_AUTO_REPAIRABLE_VERIFY_CHECKS = new Set([
  'human-gate',
  'scope-creep-guard',
  'risk-escape',
  'evidence-binding',
  'approved-sha',
  'approved-spec',
  'pr-type',
]);

/**
 * Partition failed verification gates into auto-repairable (code/test/lint
 * issues an impl harness can fix within the Impact envelope) and non-repairable
 * (governance/approval/scope boundaries that require human or spec action).
 */
export function selectAutoRepairableVerifyFailures(verifyResults = []) {
  const failed = (Array.isArray(verifyResults) ? verifyResults : []).filter((r) => r && r.status === 'fail');
  const repairable = failed.filter((r) => !NON_AUTO_REPAIRABLE_VERIFY_CHECKS.has(r.name));
  const nonRepairable = failed.filter((r) => NON_AUTO_REPAIRABLE_VERIFY_CHECKS.has(r.name));
  return { failed, repairable, nonRepairable };
}

/**
 * Build the goal-mode prompt used to repair failing verification gates without
 * allowing edits outside the declared Impact envelope or under openspec/.sdd.
 */
export function buildVerifyRepairPrompt({ prRef, prSlug, failedChecks = [], impactPaths = null } = {}) {
  const details = failedChecks
    .map((r) => `- ${r.name}: ${r.detail || 'failed'}`)
    .join('\n');
  return [
    `The following verification gate(s) failed after addressing PR #${prRef} review comments for change '${prSlug}':`,
    '',
    details,
    '',
    'Fix ONLY what is required for these verification gates to pass.',
    '',
    'Rules:',
    '- Only modify implementation/test files required to resolve the failures; do not weaken tests.',
    ...(Array.isArray(impactPaths) && impactPaths.length > 0 ? [
      `- Allowed Scope (Impact envelope; strictly enforced): ${impactPaths.join(', ')}`,
      '- Do NOT modify any file outside Allowed Scope (for example CI workflows or build configs).',
    ] : []),
    '- Do NOT modify ANY file under openspec/ or .sdd/ (specs, proposal, tasks.md, .openspec.yaml, risk files, tasks.yaml, ledger).',
    '- Run relevant tests to verify your changes.',
    '- Do NOT create git commits; leave changes uncommitted in the working tree so the tool enforces scope, commits with the required refs, and verifies.',
  ].join('\n');
}

/**
 * Revert any PR-fix edits outside the declared Impact envelope. Prompting alone
 * is not a boundary; verification would otherwise fail after an agent edits an
 * out-of-envelope file (e.g. a CI workflow) suggested by an advisory finding.
 */
export function revertOutOfScopeFixPaths({ repoRoot, preFixHead, impactPaths = [] } = {}) {
  if (!repoRoot || !preFixHead || !Array.isArray(impactPaths) || impactPaths.length === 0) return [];
  const split = (out) => String(out || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const tracked = split(git(['diff', '--name-only', preFixHead], repoRoot, { allowFail: true }));
  const untracked = split(git(['ls-files', '--others', '--exclude-standard'], repoRoot, { allowFail: true }));
  const changed = [...new Set([...tracked, ...untracked].map((f) => f.replace(/\\/g, '/')))];
  const outside = changed.filter((f) => !isScopeWithinEnvelope(f, impactPaths));
  for (const rel of outside) {
    const existsAtBase = git(['cat-file', '-e', `${preFixHead}:${rel}`], repoRoot, { allowFail: true }) !== null;
    if (existsAtBase) {
      git(['checkout', preFixHead, '--', rel], repoRoot, { allowFail: true });
    } else {
      git(['rm', '-f', '--ignore-unmatch', '--', rel], repoRoot, { allowFail: true });
      git(['reset', '-q', preFixHead, '--', rel], repoRoot, { allowFail: true });
      try { fs.rmSync(path.join(repoRoot, rel), { force: true }); } catch { /* ignore */ }
    }
  }
  return outside;
}
