import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { exists, readText, writeText } from '../lib/fs.js';
import { changeDir } from '../lib/paths.js';
import { requireRepo, toChangeSlug } from '../lib/cliutil.js';
import { git, gitPush, isGitRepo, changeOnRef, lastCommitTouching, safeCommit, resolveDefaultBranch } from '../lib/git.js';
import { loadPolicy, matchesAny } from '../lib/policy.js';
import { runLint } from './lint.js';
import { runVerify } from './verify.js';
import { fail } from '../lib/errors.js';
import { log } from '../lib/log.js';
import { assess, renderLabels, renderPRComment } from '../assess/index.js';
import { readEffectiveLevel, resolveTopology } from '../lib/level.js';
import { resolveLanguage } from '../lib/i18n.js';
import { resolveGitOrg, resolveRunnerMode } from '../lib/config.js';
import { printGateReport } from '../lib/tui.js';

const SAFE_ENV_TEMPLATE_RE = /(^|\/)\.env\.(example|sample|template|defaults|schema)$/i;
const SENSITIVE_OR_DUMP_PATTERNS = [
  { re: /(^|\/)\.env(\..+)?$/i, reason: 'dotenv file' },
  { re: /\.(pem|key|p12|pfx|jks|keystore)$/i, reason: 'cryptographic key/certificate' },
  { re: /(^|\/)id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/i, reason: 'SSH key' },
  { re: /(^|\/)(credentials|service-account[^/]*)\.(json|ya?ml)$/i, reason: 'credentials file' },
  { re: /(^|\/)\.?secrets?(\.(json|ya?ml|env|txt|toml))?$/i, reason: 'secrets file' },
  { re: /\.(hprof|dmp|core|heapdump)$/i, reason: 'crash/memory dump' },
  { re: /(^|\/)core\.\d+$/i, reason: 'core dump' },
  { re: /\.log(\.\d+)?$/i, reason: 'log artifact' },
  { re: /(^|\/)\.(?:asdlc|sdlc)\/events\.jsonl$/i, reason: 'local friction telemetry log' },
  { re: /(^|\/)(?:node_modules|\.vite|\.vitest|\.gradle|\.turbo|\.next|\.nuxt|dist|build|out|target|coverage)\//i, reason: 'dependency/build/cache artifact' },
  { re: /\.tsbuildinfo$/i, reason: 'TypeScript incremental build cache' },
];

/**
 * Smart controlled staging for Implementation PRs:
 * Stages modified/deleted tracked files and legitimate untracked source/assets,
 * while skipping untracked secrets, crash dumps, logs, and oversized blobs (> 50MB default)
 * with a warning so unattended automation never halts or leaks credentials.
 */
const ARTIFACT_DIR_RE = /(^|\/)(?:node_modules|\.vite|\.vitest|\.gradle|\.turbo|\.next|\.nuxt|dist|build|out|target|coverage|test-results|playwright-report|\.nyc_output|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache)\//i;
const ARTIFACT_FILE_RE = /(?:\.tsbuildinfo|\.log|\.DS_Store|Thumbs\.db)$/i;
// Governance sync outputs belong to archive/spec stages, not Implementation PRs.
const GOVERNANCE_SYNC_RE = /^(?:openspec\/changes\/archive|openspec\/specs)(?:\/|$)/i;

export function stageImplementationChanges(repoRoot, opts = {}) {
  const policy = opts.policy ?? loadPolicy(repoRoot);
  const maxMb = Number(opts.maxFileSizeMb ?? policy?.staging?.max_file_size_mb ?? 50);
  const maxBytes = maxMb * 1024 * 1024;
  const extraIgnoreGlobs = Array.isArray(policy?.staging?.ignore_patterns) ? policy.staging.ignore_patterns : [];

  // 1. Stage all tracked file modifications & deletions (excluding dependency/build/cache artifacts)
  git(['add', '-u'], repoRoot, { allowFail: true });
  const stagedTracked = (git(['diff', '--cached', '--name-only'], repoRoot, { allowFail: true }) ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim().replace(/\\/g, '/'))
    .filter(Boolean);
  for (const f of stagedTracked) {
    if (ARTIFACT_DIR_RE.test(f) || ARTIFACT_FILE_RE.test(f) || GOVERNANCE_SYNC_RE.test(f)) {
      git(['reset', '-q', 'HEAD', '--', f], repoRoot, { allowFail: true });
    }
  }

  // 2. Inspect untracked files respecting .gitignore
  const untrackedOut = git(['ls-files', '--others', '--exclude-standard'], repoRoot, { allowFail: true }) ?? '';
  const untracked = untrackedOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);

  const staged = [];
  const skipped = [];

  for (const rel of untracked) {
    const norm = rel.replace(/\\/g, '/');

    if (extraIgnoreGlobs.length > 0 && matchesAny(norm, extraIgnoreGlobs)) {
      const reason = 'matched policy.staging.ignore_patterns';
      skipped.push({ file: norm, reason });
      continue;
    }

    if (ARTIFACT_DIR_RE.test(norm) || ARTIFACT_FILE_RE.test(norm)) {
      skipped.push({ file: norm, reason: 'build/test artifact' });
      continue;
    }
    if (GOVERNANCE_SYNC_RE.test(norm)) {
      skipped.push({ file: norm, reason: 'governance archive/spec sync output' });
      continue;
    }

    if (!SAFE_ENV_TEMPLATE_RE.test(norm)) {
      const matchedRule = SENSITIVE_OR_DUMP_PATTERNS.find((r) => r.re.test(norm));
      if (matchedRule) {
        skipped.push({ file: norm, reason: matchedRule.reason });
        continue;
      }
    }

    try {
      const stat = fs.statSync(path.join(repoRoot, rel));
      if (stat.isFile() && stat.size > maxBytes) {
        const sizeMb = (stat.size / (1024 * 1024)).toFixed(1);
        const reason = `size ${sizeMb}MB exceeds ${maxMb}MB limit`;
        skipped.push({ file: norm, reason });
        continue;
      }
    } catch { /* ignore stat race */ }

    try {
      git(['add', '--', rel], repoRoot);
      staged.push(norm);
    } catch (err) {
      log.warn(`failed to stage file: ${norm} (${err.message})`);
    }
  }

  if (skipped.length > 0) {
    if (skipped.length <= 3) {
      for (const s of skipped) {
        log.warn(`skipped untracked file: ${s.file} (${s.reason})`);
      }
    } else {
      const groupCounts = new Map();
      for (const s of skipped) {
        const segs = s.file.split('/');
        const bucket = segs.length > 1 ? `${segs.slice(0, Math.min(2, segs.length - 1)).join('/')}/` : s.file;
        groupCounts.set(bucket, (groupCounts.get(bucket) || 0) + 1);
      }
      const topGroups = [...groupCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([k, count]) => `${k} (${count})`);
      const more = groupCounts.size > 4 ? `, +${groupCounts.size - 4} more` : '';
      log.warn(`skipped ${skipped.length} untracked artifact/sensitive file(s): ${topGroups.join(', ')}${more}`);
    }
  }

  return { staged, skipped };
}

export const ASDLC_LABELS = {
  'asdlc:spec-review': {
    color: '1d76db',
    description: 'Agentic SDLC: Spec PR undergoing AI and domain review',
  },
  'asdlc:impl-review': {
    color: '5319e7',
    description: 'Agentic SDLC: Implementation PR undergoing AI and verification review',
  },
  'spec': {
    color: 'bfdadc',
    description: 'Agentic SDLC: Specification draft or delta',
  },
  'impl': {
    color: '0e8a16',
    description: 'Agentic SDLC: Verified implementation',
  },
  'asdlc:needs-grill': {
    color: 'fbca04',
    description: 'Agentic SDLC: Draft Spec PR awaiting async grill answers',
  },
};

export function ensureGitLabLabels(repoRoot, remoteInfo, labelNames = Object.keys(ASDLC_LABELS)) {
  if (!remoteInfo?.isGitLab || !remoteInfo.repoPath) return;
  for (const name of labelNames) {
    const meta = ASDLC_LABELS[name];
    if (!meta) continue;
    try {
      execFileSync('glab', [
        'api', '-X', 'POST',
        `projects/${encodeURIComponent(remoteInfo.repoPath)}/labels`,
        '-f', `name=${name}`,
        '-f', `color=#${meta.color}`,
        '-f', `description=${meta.description}`,
      ], { cwd: repoRoot, stdio: 'ignore' });
    } catch {
      // ignore if glab is unavailable or label already exists
    }
  }
}

export function ensureRemoteLabels(repoRoot, labelNames = Object.keys(ASDLC_LABELS)) {
  for (const name of labelNames) {
    const meta = ASDLC_LABELS[name];
    if (!meta) continue;
    try {
      execFileSync('gh', [
        'label', 'create', name,
        '--description', meta.description,
        '--color', meta.color,
        '--force',
      ], { cwd: repoRoot, stdio: 'ignore' });
    } catch {
      // ignore if gh is not installed, not authenticated, or not a GitHub repo
    }
  }
}

/**
 * Ensure an `origin` git remote exists; when missing, auto-create a private GitHub repository
 * under `git.org` (if configured) or the user's personal account, and push `targetBranch`.
 */
export function ensureOriginRemote(repoRoot, { targetBranch = 'main', cliOrg = null, execFn = execFileSync } = {}) {
  const existing = git(['remote', 'get-url', 'origin'], repoRoot, { allowFail: true });
  if (existing) return { created: false, remoteUrl: existing, targetSlug: null };

  const org = resolveGitOrg({ cliOrg, repoRoot });
  const rawName = path.basename(path.resolve(repoRoot));
  const repoName = rawName.replace(/[^A-Za-z0-9._-]/g, '-') || 'asdlc-project';
  const targetSlug = org ? `${org}/${repoName}` : repoName;

  log.step(`no origin remote found; creating private GitHub repo '${targetSlug}'...`);
  try {
    execFn('gh', ['repo', 'create', targetSlug, '--private', '--source=.', '--remote=origin'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const base = String(targetBranch || 'main').replace(/^origin\//, '');
    const hasBase = git(['rev-parse', '--verify', base], repoRoot, { allowFail: true }) !== null;
    if (hasBase) {
      execFn('git', ['push', '-u', 'origin', base], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    }
    const createdUrl = git(['remote', 'get-url', 'origin'], repoRoot, { allowFail: true });
    if (createdUrl) {
      log.ok(`created remote repo '${targetSlug}' -> ${createdUrl}`);
    }
    return { created: Boolean(createdUrl), remoteUrl: createdUrl, targetSlug };
  } catch (err) {
    log.warn(`auto-create remote repo '${targetSlug}' skipped: ${err?.message || err}`);
    return { created: false, remoteUrl: null, targetSlug, error: err?.message || String(err) };
  }
}

function parsePrNumber(prUrl) {
  const m = String(prUrl || '').match(/\/(?:pull|merge_requests)\/(\d+)(?:$|[/?#])/);
  return m ? Number(m[1]) : null;
}

/**
 * Pure auto-merge eligibility matrix. Only auto + goal + L0/L1 with AI-only
 * approval and no escalation may auto-merge. All other modes are untouched.
 */
export function decideAutoMerge({
  assessment,
  workflowMode,
  runnerMode,
  isSpec = false,
  prCreated = false,
  prUrl = null,
  escalatedInImpl = false,
  autoMerge = undefined,
} = {}) {
  if (autoMerge === false) return { eligible: false, reason: 'disabled_by_flag' };
  if (isSpec) return { eligible: false, reason: 'spec_pr' };
  if (!prCreated || !prUrl) return { eligible: false, reason: 'pr_not_created' };
  if (workflowMode !== 'auto') return { eligible: false, reason: `workflow_${workflowMode || 'unknown'}` };
  if (runnerMode !== 'goal') return { eligible: false, reason: `runner_${runnerMode || 'unknown'}` };
  if (escalatedInImpl) return { eligible: false, reason: 'escalated_in_impl' };
  if ((assessment?.reason_codes || []).includes('ESCALATED_IN_IMPL')) {
    return { eligible: false, reason: 'escalated_in_impl' };
  }
  const gov = assessment?.governance || {};
  if (gov.auto_approval !== 'enabled') return { eligible: false, reason: 'auto_approval_disabled' };
  if (gov.implementation_review !== 'ai') return { eligible: false, reason: 'human_review_required' };
  const level = assessment?.risk?.level || null;
  if (level !== 'L0' && level !== 'L1') return { eligible: false, reason: `risk_${level || 'unknown'}` };
  if (assessment?.risk?.confidence === 'low') return { eligible: false, reason: 'low_confidence' };
  return { eligible: true, reason: 'eligible' };
}

function enableGitHubAutoMerge(repoRoot, prUrl, method = 'merge') {
  const prNum = parsePrNumber(prUrl);
  if (!prNum) return { enabled: false, error: 'PR number not found in URL' };
  const mergeFlag = method === 'squash' ? '--squash' : method === 'rebase' ? '--rebase' : '--merge';
  try {
    execFileSync('gh', ['pr', 'merge', String(prNum), '--auto', mergeFlag], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { enabled: true, prNumber: prNum };
  } catch (err) {
    const detail = String(err?.stderr || err?.stdout || err?.message || '').trim().slice(0, 300);
    return { enabled: false, prNumber: prNum, error: detail || 'gh pr merge --auto failed' };
  }
}

export async function createPR(changeId, targetBranch, opts = {}) {
  const repoRoot = requireRepo(opts);
  if (!isGitRepo(repoRoot)) fail('not a git repository');

  const slug = toChangeSlug(changeId);
  const cdir = changeDir(repoRoot, slug);
  if (!exists(cdir)) fail(`change '${slug}' not found`);

  // Detect PR type 100% automatically (Spec PR vs Impl PR)
  const metaPath = path.join(cdir, '.openspec.yaml');
  const metaText = exists(metaPath) ? readText(metaPath) : '';
  const tbMatch = metaText.match(/^\s*targetBranch:\s*['"]?([^\s'"]+)['"]?\s*$/m);
  const metaTargetBranch = tbMatch ? tbMatch[1] : null;
  if (!targetBranch) {
    targetBranch = metaTargetBranch || resolveDefaultBranch(repoRoot).replace(/^origin\//, '');
  }
  const statusMatch = metaText.match(/^\s*status:\s*['"]?([^\s'"]+)['"]?\s*$/m);
  const changeStatus = statusMatch ? statusMatch[1].toLowerCase() : '';
  const shaMatch = metaText.match(/^\s*specSha:\s*['"]?([^\s'"]+)['"]?\s*$/m);
  const specSha = shaMatch ? shaMatch[1] : null;

  const tasksPath = path.join(cdir, 'tasks.md');
  const tasksText = exists(tasksPath) ? readText(tasksPath) : '';
  const uncheckedCount = (tasksText.match(/^\s*-\s+\[\s\]/gm) ?? []).length;
  const checkedCount = (tasksText.match(/^\s*-\s+\[[xX]\]/gm) ?? []).length;

  const currentBranch = (git(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot) ?? '').trim();
  if (currentBranch === targetBranch) {
    fail(`cannot create a PR from '${currentBranch}' into itself. Please switch to a feature branch first (e.g. \`git checkout -b spec/${slug}\` or \`git checkout -b impl/${slug}\`)`);
  }

  // Check if the spec is already approved/merged into targetBranch
  const isApprovedOnTarget = changeOnRef(repoRoot, targetBranch, slug)
    || changeOnRef(repoRoot, `origin/${targetBranch}`, slug)
    || Boolean(lastCommitTouching(repoRoot, targetBranch, [`openspec/changes/${slug}/proposal.md`]));

  // Inspect both committed diff and uncommitted working-tree changes to correctly detect source modifications
  const diffFilesPre = (git(['diff', '--name-only', `${targetBranch}...HEAD`], repoRoot, { allowFail: true }) ?? '')
    .split(/\r?\n/).filter(Boolean);
  const statusLines = (git(['status', '--porcelain', '-uall'], repoRoot, { allowFail: true }) ?? '')
    .split(/\r?\n/).filter(Boolean);
  const uncommittedFiles = statusLines.map((l) => l.replace(/^\s*\S+\s+/, '').trim()).filter(Boolean);
  const allPotentialFiles = [...diffFilesPre, ...uncommittedFiles];
  const hasSourceChanges = allPotentialFiles.some((f) => !f.startsWith(`openspec/changes/${slug}/`));

  const topology = resolveTopology({ repoRoot, slug, baseRef: targetBranch, cliMode: opts.mode });
  const resolvedMode = topology.mode;
  const isSinglePr = topology.isSinglePr;

  let prType;
  if (opts.type) {
    prType = opts.type.toLowerCase();
  } else if (
    isApprovedOnTarget ||
    changeStatus === 'ready_for_impl' ||
    Boolean(specSha) ||
    currentBranch.startsWith('impl/') ||
    (isSinglePr && hasSourceChanges) ||
    (hasSourceChanges && (checkedCount > 0 || uncheckedCount === 0))
  ) {
    prType = 'impl';
  } else {
    prType = 'spec';
  }

  const isSpec = prType === 'spec';
  const isDraftSpec = Boolean(opts.draft);
  if (isDraftSpec && !isSpec) {
    fail('--draft is only supported for Spec PRs (Stage 2/3)');
  }
  const labelPrefix = isSpec ? (isDraftSpec ? 'asdlc:needs-grill' : 'asdlc:spec-review') : 'asdlc:impl-review';
  const secondaryLabel = isSpec ? 'spec' : 'impl';
  const prTypeName = isSpec ? (isDraftSpec ? 'Draft Spec PR' : 'Spec PR') : 'Implementation PR';

  // 1. Stage & commit any unstaged changes BEFORE running pre-flight gates,
  // ensuring runVerify and runLint evaluate the true, complete state being pushed.
  try {
    if (isSpec) {
      git(['add', `openspec/changes/${slug}`], repoRoot);
      const status = git(['status', '--porcelain', `openspec/changes/${slug}`], repoRoot);
      if (status) {
        safeCommit(repoRoot, `spec(${slug}): specify feature intent`);
        log.ok('committed latest spec changes');
      }
    } else {
      stageImplementationChanges(repoRoot);
      const diffCached = git(['diff', '--cached', '--name-only'], repoRoot, { allowFail: true });
      if (diffCached && diffCached.trim()) {
        safeCommit(repoRoot, `impl(${slug}): implement verified changes`);
        log.ok('committed latest implementation changes');
      }
    }
  } catch { /* ignore */ }

  const diffFiles = (git(['diff', '--name-only', `${targetBranch}...HEAD`], repoRoot, { allowFail: true }) ?? '')
    .split(/\r?\n/).filter(Boolean);

  // 2. Pre-flight self-check (evaluates committed HEAD vs targetBranch).
  // Gate output stays inside the PR TUI: one concise line on success; compact
  // failed-check report on failure; --verbose expands the full check list.
  if (isSpec) {
    log.step(`running spec lint pre-flight for ${slug}...`);
    const lintResults = [];
    const lintExit = runLint(slug, {
      repoRoot,
      json: true,
      quiet: true,
      allowOpenClarifications: isDraftSpec,
      outResults: lintResults,
    });
    if (lintExit !== 0) {
      if (lintResults.length > 0) {
        printGateReport({ title: 'lint', results: lintResults, verbose: Boolean(opts.verbose) });
      }
      fail(`spec lint failed; fix all blocking findings before opening the Spec PR (run \`asdlc lint ${slug}\`)`);
    }
    if (opts.verbose && lintResults.length > 0) {
      printGateReport({ title: 'lint', results: lintResults, verbose: true });
    }
    log.ok(isDraftSpec ? 'spec lint pre-flight passed (draft mode: [OPEN] questions deferred to PR)' : 'spec lint pre-flight passed');
  } else {
    log.step(`running implementation verify pre-flight for ${slug}...`);
    let verifyBaseRef = targetBranch;
    if (targetBranch && !targetBranch.includes('/')) {
      const remoteRef = `origin/${targetBranch}`;
      git(['fetch', '--quiet', 'origin', targetBranch], repoRoot, { allowFail: true });
      if (git(['rev-parse', '--verify', '--quiet', remoteRef], repoRoot, { allowFail: true })) {
        verifyBaseRef = remoteRef;
      }
    }
    const verifyResults = [];
    const verifyExit = runVerify(slug, {
      repoRoot,
      base: verifyBaseRef,
      protectedBranch: verifyBaseRef,
      openingPr: true,
      mode: resolvedMode,
      ...opts,
      json: true,
      quiet: true,
      outResults: verifyResults,
    });
    if (verifyExit !== 0) {
      if (verifyResults.length > 0) {
        printGateReport({ title: 'verify', results: verifyResults, verbose: Boolean(opts.verbose) });
      }
      fail(`implementation verification failed; all verification gates must pass before opening the Implementation PR (run \`asdlc verify ${slug}\`)`);
    }
    if (opts.verbose && verifyResults.length > 0) {
      printGateReport({ title: 'verify', results: verifyResults, verbose: true });
    }
    log.ok('implementation verify pre-flight passed');
  }

  // 3. Extract Title and Description from proposal.md
  const proposalPath = path.join(cdir, 'proposal.md');
  if (!exists(proposalPath)) fail(`proposal.md missing for ${slug}`);
  const proposalText = readText(proposalPath);

  let title = `${isSpec ? 'spec' : 'impl'}(${slug})`;
  const titleMatch = proposalText.match(/^#\s*(?:Proposal:\s*)?([^\n\r]+)/im);
  if (titleMatch && titleMatch[1]) {
    const raw = titleMatch[1].replace(/<!--[\s\S]*?-->/g, '').trim();
    if (raw) title = `${isSpec ? 'spec' : 'impl'}(${slug}): ${raw}`;
  }

  // 4. Push to remote (auto-create origin if missing; fail fast if origin exists and push fails)
  let remoteUrl = git(['remote', 'get-url', 'origin'], repoRoot, { allowFail: true });
  const allowAutoRepo = !opts.dryRun
    && opts.autoCreateRepo !== false
    && !process.env.NODE_TEST_CONTEXT
    && !process.execArgv.includes('--test')
    && !process.env.ASDLC_NO_AUTO_REPO;
  if (!remoteUrl && allowAutoRepo) {
    const ensured = ensureOriginRemote(repoRoot, { targetBranch, cliOrg: opts.org });
    remoteUrl = ensured.remoteUrl;
  }
  const remoteInfo = parseRemoteUrl(remoteUrl);
  if (remoteUrl) {
    log.step(`pushing branch '${currentBranch}' to origin...`);
    const pushArgs = ['-c', 'http.postBuffer=524288000', 'push', '-u', 'origin', currentBranch];
    let push = gitPush(pushArgs, repoRoot);
    if (!push.ok) {
      log.warn(`git push failed (${push.detail}); retrying once...`);
      push = gitPush(pushArgs, repoRoot);
    }
    if (!push.ok) {
      fail(`git push to origin failed: ${push.detail}`);
    }
    if (opts.verbose && !opts.quiet && !opts.json && push.output) {
      for (const line of push.output.split(/\r?\n|\r/).map((l) => l.trim()).filter(Boolean)) {
        log.info(`  ${line}`);
      }
    }
    log.ok(`pushed branch '${currentBranch}' to origin`);
  } else {
    log.warn('git push skipped: no origin remote configured');
  }

  // 5. Build PR body
  let body = '';
  if (isSpec) {
    body = `## 🤖 Agentic SDLC — Spec Review

**Change ID**: \`${slug}\`
**Target Branch**: \`${targetBranch}\`
**Spec Branch**: \`${currentBranch}\`

---

${proposalText}
`;
  } else {
    body = `## 🤖 Agentic SDLC — Implementation Review

**Change ID**: \`${slug}\`
**Target Branch**: \`${targetBranch}\`
**Implementation Branch**: \`${currentBranch}\`

### 📋 Completed Tasks & TDD Evidence
${tasksText || '(no tasks recorded)'}

---

### 🎯 Approved Intent
${proposalText}
`;
  }

  // 6. Assessment Governance & PR Metadata
  const assessment = assess({
    stage: isSpec ? 'spec' : 'impl',
    changeId: slug,
    baseSha: targetBranch,
    headSha: 'HEAD',
    changedFiles: diffFiles,
    repoRoot,
    mode: resolvedMode,
    persist: false
  });
  const assessLabels = renderLabels(assessment);
  const resolvedLang = resolveLanguage({ cliLang: opts.lang, repoRoot, baseRef: targetBranch });
  const assessComment = renderPRComment(assessment, { language: resolvedLang });
  const labelsToApply = Array.from(new Set([labelPrefix, secondaryLabel, ...assessLabels]));

  body = `${body}\n\n---\n\n${assessComment}\n`;

  // 7. Multi-tier PR creation strategy:
  // Tier 1: Platform CLI (gh / glab)
  // Tier 2: Direct REST API (GITHUB_TOKEN / GITLAB_TOKEN)
  // Tier 3: 1-click Web compare URL fallback
  let prCreated = false;
  let prUrl = null;

  // Pre-provision governance labels on remote before PR creation (so gh/glab doesn't reject unknown labels)
  if (remoteInfo?.isGitHub) {
    ensureRemoteLabels(repoRoot, labelsToApply);
  } else if (remoteInfo?.isGitLab) {
    ensureGitLabLabels(repoRoot, remoteInfo, labelsToApply);
  }

  // Attempt Tier 1: CLI (gh)
  const draftArgs = isDraftSpec ? ['--draft'] : [];
  try {
    const out = execFileSync('gh', [
      'pr', 'create',
      ...draftArgs,
      '--title', title,
      '--body', body,
      '--base', targetBranch,
      '--head', currentBranch,
      '--label', labelsToApply.join(','),
    ], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    prCreated = true;
    prUrl = out.trim();
  } catch {
    try {
      const out = execFileSync('gh', [
        'pr', 'create',
        ...draftArgs,
        '--title', title,
        '--body', body,
        '--base', targetBranch,
        '--head', currentBranch,
        '--label', labelPrefix,
      ], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      prCreated = true;
      prUrl = out.trim();
    } catch {
      try {
        const out = execFileSync('gh', [
          'pr', 'create',
          ...draftArgs,
          '--title', title,
          '--body', body,
          '--base', targetBranch,
          '--head', currentBranch,
        ], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        prCreated = true;
        prUrl = out.trim();
      } catch {
        // Check if PR for current branch already exists on GitHub
        try {
          const existingOut = execFileSync('gh', [
            'pr', 'view', currentBranch,
            '--json', 'url',
            '-q', '.url',
          ], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
          if (existingOut && existingOut.trim()) {
            prCreated = true;
            prUrl = existingOut.trim();
          }
        } catch {
          // gh not available or failed
        }
      }
    }
  }

  // If created or found via gh, guarantee labels are attached even if initial create omitted them
  if (prCreated && remoteInfo?.isGitHub) {
    try {
      execFileSync('gh', [
        'pr', 'edit', currentBranch,
        '--add-label', `${labelPrefix},${secondaryLabel}`,
      ], { cwd: repoRoot, stdio: 'ignore' });
    } catch {
      // ignore
    }
  }

  // Attempt Tier 1: CLI (glab for GitLab)
  if (!prCreated) {
    try {
      const out = execFileSync('glab', [
        'mr', 'create',
        '--title', title,
        '--description', body,
        '--target-branch', targetBranch,
        '--source-branch', currentBranch,
        '--label', `${labelPrefix},${secondaryLabel}`,
        ...draftArgs,
      ], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      prCreated = true;
      prUrl = out.trim();
    } catch {
      // glab not available
    }
  }

  // Attempt Tier 2: Direct REST API via fetch (Node 20+)
  if (!prCreated && remoteInfo) {
    const ghToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    const glToken = process.env.GITLAB_TOKEN || process.env.CI_JOB_TOKEN || process.env.GL_TOKEN;

    if (remoteInfo.isGitHub && ghToken) {
      try {
        const apiBase = remoteInfo.host === 'github.com'
          ? 'https://api.github.com'
          : `${remoteInfo.protocol}//${remoteInfo.host}/api/v3`;
        const apiUrl = `${apiBase}/repos/${remoteInfo.repoPath}/pulls`;
        const res = await fetch(apiUrl, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${ghToken}`,
            'Accept': 'application/vnd.github+json',
            'User-Agent': 'asdlc-cli',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            title,
            body,
            head: currentBranch,
            base: targetBranch,
          }),
        });
        if (res.ok) {
          const data = await res.json();
          prCreated = true;
          prUrl = data.html_url;

          // Attach labels via GitHub Issues API (pull requests are issues in GitHub)
          if (data.number) {
            // Pre-create labels if missing
            for (const lbl of [labelPrefix, secondaryLabel]) {
              const meta = ASDLC_LABELS[lbl];
              try {
                await fetch(`${apiBase}/repos/${remoteInfo.repoPath}/labels`, {
                  method: 'POST',
                  headers: {
                    'Authorization': `Bearer ${ghToken}`,
                    'Accept': 'application/vnd.github+json',
                    'User-Agent': 'asdlc-cli',
                    'Content-Type': 'application/json',
                  },
                  body: JSON.stringify({
                    name: lbl,
                    color: meta?.color || '1d76db',
                    description: meta?.description || '',
                  }),
                });
              } catch { /* already exists or ignored */ }
            }

            try {
              const labelUrl = `${apiBase}/repos/${remoteInfo.repoPath}/issues/${data.number}/labels`;
              await fetch(labelUrl, {
                method: 'POST',
                headers: {
                  'Authorization': `Bearer ${ghToken}`,
                  'Accept': 'application/vnd.github+json',
                  'User-Agent': 'asdlc-cli',
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({ labels: [labelPrefix, secondaryLabel] }),
              });
            } catch { /* ignore label add error */ }
          }
        }
      } catch {
        // API attempt failed
      }
    } else if (remoteInfo.isGitLab && glToken) {
      try {
        const projectId = encodeURIComponent(remoteInfo.repoPath);
        const apiUrl = `${remoteInfo.protocol}//${remoteInfo.host}/api/v4/projects/${projectId}/merge_requests`;
        const res = await fetch(apiUrl, {
          method: 'POST',
          headers: {
            'PRIVATE-TOKEN': glToken,
            'User-Agent': 'asdlc-cli',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            title: isDraftSpec && !title.startsWith('Draft: ') ? `Draft: ${title}` : title,
            description: body,
            source_branch: currentBranch,
            target_branch: targetBranch,
            labels: `${labelPrefix},${secondaryLabel}`,
          }),
        });
        if (res.ok) {
          const data = await res.json();
          prCreated = true;
          prUrl = data.web_url;
        }
      } catch {
        // GitLab API attempt failed
      }
    }
  }

  if (prCreated && prUrl) {
    log.ok(`${prTypeName} automatically created: ${prUrl}`);
    const prNumForHint = parsePrNumber(prUrl);
    if (prNumForHint && !opts.json && !opts.quiet) {
      log.info(`  review feedback: asdlc fix ${prNumForHint}`);
    }
  } else {
    log.info('');
    log.ok(`Branch '${currentBranch}' pushed and ready for ${prTypeName}.`);
    log.info(`Target: ${targetBranch} | Title: "${title}" | Labels: ${labelPrefix}, ${secondaryLabel}`);

    // Tier 3: Browser 1-click fallback link
    if (remoteInfo) {
      if (remoteInfo.isGitHub) {
        const webUrl = `${remoteInfo.protocol}//${remoteInfo.host}/${remoteInfo.repoPath}/compare/${targetBranch}...${currentBranch}?expand=1&labels=${secondaryLabel},${labelPrefix}`;
        log.info(`👉 Click to open and create PR in browser: ${webUrl}`);
      } else if (remoteInfo.isGitLab) {
        const webUrl = `${remoteInfo.protocol}//${remoteInfo.host}/${remoteInfo.repoPath}/-/merge_requests/new?merge_request[source_branch]=${currentBranch}&merge_request[target_branch]=${targetBranch}&merge_request[labels]=${labelPrefix},${secondaryLabel}`;
        log.info(`👉 Click to open and create MR in browser: ${webUrl}`);
      }
    } else {
      log.info(`(Install 'gh' / 'glab' CLI or set GITHUB_TOKEN for 1-click automatic PR creation)`);
    }
  }

  // Persist targetBranch/prUrl to .openspec.yaml for full traceability, then
  // commit (and push when a remote exists) so `asdlc pr` never leaves the
  // caller's checkout dirty with metadata noise.
  if (exists(metaPath)) {
    const originalMeta = readText(metaPath);
    let metaTextUpdated = originalMeta;
    const upsertKey = (text, key, val) => {
      const re = new RegExp(`^\\s*${key}:\\s*.*$`, 'm');
      return re.test(text) ? text.replace(re, `${key}: "${val}"`) : `${text.trimEnd()}\n${key}: "${val}"\n`;
    };
    metaTextUpdated = upsertKey(metaTextUpdated, 'targetBranch', targetBranch);
    metaTextUpdated = upsertKey(metaTextUpdated, 'lastPrType', prType);
    if (prUrl) metaTextUpdated = upsertKey(metaTextUpdated, 'prUrl', prUrl);
    if (metaTextUpdated !== originalMeta) {
      writeText(metaPath, metaTextUpdated);
      if (!opts.dryRun) {
        try {
          git(['add', '--', `openspec/changes/${slug}/.openspec.yaml`], repoRoot, { allowFail: true });
          const stagedMeta = git(['diff', '--cached', '--name-only', '--', `openspec/changes/${slug}/.openspec.yaml`], repoRoot, { allowFail: true });
          if (stagedMeta && stagedMeta.trim()) {
            safeCommit(repoRoot, `chore(${slug}): record PR metadata`);
            if (remoteUrl) {
              let pushedMeta = false;
              let lastPushErr = null;
              for (let attempt = 1; attempt <= 2; attempt += 1) {
                try {
                  execFileSync('git', ['push', 'origin', currentBranch], { cwd: repoRoot, stdio: 'ignore' });
                  pushedMeta = true;
                  break;
                } catch (pushErr) {
                  lastPushErr = pushErr;
                  if (attempt === 1) {
                    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000); } catch { /* ignore */ }
                  }
                }
              }
              if (!pushedMeta) {
                log.warn(`PR metadata commit is local but push failed: ${lastPushErr?.message || 'unknown error'}`);
                log.hint(`next: run \`git push origin ${currentBranch}\` to sync PR metadata`);
              }
            }
          }
        } catch (metaErr) {
          log.warn(`could not commit PR metadata: ${metaErr.message}`);
        }
      }
    }
  }

  // Auto-merge gate: only auto + goal + L0/L1 with AI-only approval may enable
  // GitHub auto-merge. Every other mode/combination is left untouched.
  const metaTextForMerge = exists(metaPath) ? readText(metaPath) : '';
  const metaRunnerMatch = metaTextForMerge.match(/^\s*runnerMode:\s*['"]?([^\s'"]+)['"]?\s*$/m);
  const escalatedInImpl = /^\s*escalatedInImpl:\s*['"]?true['"]?\s*$/mi.test(metaTextForMerge)
    || (assessment.reason_codes || []).includes('ESCALATED_IN_IMPL');
  const runnerMode = opts.runnerMode
    || (metaRunnerMatch ? metaRunnerMatch[1] : null)
    || resolveRunnerMode({
      repoRoot,
      baseRef: targetBranch,
      riskLevel: assessment.risk?.level || null,
      confidence: assessment.risk?.confidence || null,
      mandatoryHumanReview: assessment.governance?.implementation_review === 'ai+human',
    });
  const autoMergeDecision = decideAutoMerge({
    assessment,
    workflowMode: resolvedMode,
    runnerMode,
    isSpec,
    prCreated,
    prUrl,
    escalatedInImpl,
    autoMerge: opts.autoMerge,
  });
  let autoMerge = { ...autoMergeDecision, enabled: false };
  if (autoMergeDecision.eligible) {
    if (remoteInfo?.isGitHub) {
      const res = enableGitHubAutoMerge(repoRoot, prUrl, opts.mergeMethod || 'merge');
      autoMerge = { ...autoMergeDecision, ...res };
      if (res.enabled) {
        log.ok(`PR #${res.prNumber} auto-merge enabled (auto + goal + ${assessment.risk?.level || 'L0/L1'}).`);
      } else {
        log.warn(`PR #${prUrl} auto-merge not enabled: ${res.error}`);
      }
    } else {
      autoMerge = { ...autoMergeDecision, enabled: false, reason: 'platform_unsupported' };
      log.info(`Auto-merge skipped: platform '${remoteInfo?.isGitHub ? 'github' : 'non-github'}' is not supported by this gate.`);
    }
  } else if (resolvedMode === 'auto' && runnerMode !== 'goal') {
    log.info(`Auto-merge skipped: runner mode is '${runnerMode}' (guided keeps human merge).`);
  }

  return { slug, type: prType, title, targetBranch, prUrl, labels: [labelPrefix, secondaryLabel], autoMerge };
}

// Backwards-compatible export
export function createSpecPR(changeId, targetBranch, opts = {}) {
  return createPR(changeId, targetBranch, { type: 'spec', ...opts });
}

import { parseRemoteUrl } from '../lib/remote.js';

export { parseRemoteUrl };

export function register(program) {
  program
    .command('pr <changeId> [targetBranch]')
    .description('automatically open a Spec or Implementation PR: auto-detects stage, pre-flight checks, pushes branch, and attaches labels for CI AI review')
    .option('--mode <mode>', 'workflow mode: auto (default) | supervised | spec-first')
    .option('--target-branch <branch>', 'PR target branch (merge target; overrides positional target)')
    .option('--runner-mode <mode>', 'runner mode context for auto-merge eligibility (guided | goal)')
    .option('--auto-merge', 'enable auto-merge when governance matrix allows (auto + goal + L0/L1)')
    .option('--no-auto-merge', 'disable auto-merge even when eligible')
    .option('--merge-method <method>', 'auto-merge method: merge (default) | squash | rebase', 'merge')
    .option('--lang <lang>', 'PR summary language: en (default) | zh-CN')
    .option('--draft', 'open a Draft Spec PR (asdlc:needs-grill) when clarifications.md still has [OPEN] items')
    .option('--org <org>', 'GitHub org or GitLab group when auto-creating a missing origin remote')
    .option('--verbose', 'expand pre-flight gates and push transport details')
    .option('--quiet', 'suppress verbose detail output')
    .option('--repo-root <path>')
    .action(async (changeId, targetBranch, opts) => {
      await createPR(changeId, opts.targetBranch || targetBranch, opts);
    });
}

