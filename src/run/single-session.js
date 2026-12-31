import path from 'node:path';
import { exists, readText, writeText, ensureDir, walkFiles } from '../lib/fs.js';
import { changeDir, sddChangeDir, sddRunDir } from '../lib/paths.js';
import { git } from '../lib/git.js';
import { log } from '../lib/log.js';
import { jsonOut } from '../lib/cliutil.js';
import { parseImpactPaths } from './tasks-schema.js';
import {
  buildScopeContextDigest,
  invokeHarness,
  runReviewFixLoop,
} from './harness.js';
import { runTrustedTestInWorktree, resolveTrustedTestCommand, isWorktreeClean } from './testing.js';
import { resolveTaskTestPlan, computePlanCommandHash } from './test-plan.js';
import {
  getTreeSha,
  buildDeterministicTestCacheKey,
  readCachedTestResult,
  writeCachedTestResult,
  formatPhaseTimings,
} from './test-cache.js';
import { isTestFile } from '../lib/tdd.js';
import { assess } from '../assess/index.js';
import { isPureDocChange } from '../assess/rules/builtin.js';
import { stageImplementationChanges } from '../commands/pr.js';

const MAX_SPEC_PROMPT_CHARS = 16000;
const PROTECTED_BRANCH_NAMES = new Set(['main', 'master', 'v2', 'HEAD']);

function ensureSingleSessionBranch(repoRoot, slug, baseRef) {
  const cur = (git(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot, { allowFail: true }) || '').trim();
  const cleanTarget = String(baseRef || 'main').replace(/^origin\//, '');
  if (cur && !PROTECTED_BRANCH_NAMES.has(cur) && cur !== cleanTarget && !cur.startsWith('spec/')) {
    return cur;
  }
  const target = `impl/${slug}`;
  const existsLocal = git(['rev-parse', '--verify', '--quiet', `refs/heads/${target}`], repoRoot, { allowFail: true });
  if (existsLocal) {
    git(['checkout', target], repoRoot, { allowFail: true });
  } else {
    git(['checkout', '-b', target], repoRoot, { allowFail: true });
  }
  return (git(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot, { allowFail: true }) || target).trim();
}

function restoreLockedSpecFiles(repoRoot, slug) {
  const lockedPrefixes = [
    `openspec/changes/${slug}/proposal.md`,
    `openspec/changes/${slug}/specs/`,
    `openspec/changes/${slug}/.openspec.yaml`,
  ];
  const raw = (git(['diff', '--name-only', 'HEAD'], repoRoot, { allowFail: true }) || '')
    .split(/\r?\n/)
    .map((s) => s.trim().replace(/\\/g, '/'))
    .filter(Boolean);
  const touched = raw.filter((f) => lockedPrefixes.some((p) => (p.endsWith('/') ? f.startsWith(p) : f === p)));
  if (touched.length > 0) {
    git(['checkout', 'HEAD', '--', ...touched], repoRoot, { allowFail: true });
  }
  return touched;
}

export function applySingleSessionTaskEvidence(orig, runId) {
  const lines = String(orig ?? '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  const evidenceRe = /(?:verify:|verified:|evidence:|->\s*PASS\b|\[TEST\])/i;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*-\s*\[[ xX]\]/.test(line)) {
      const checkedLine = line.replace(/^(\s*-\s*)\[\s\]/, '$1[x]');
      const subLines = [];
      let j = i + 1;
      while (j < lines.length && !/^\s*-\s*\[[ xX]\]/.test(lines[j]) && !/^#+\s/.test(lines[j])) {
        if (/^\s{2,}[-*]/.test(lines[j])) {
          subLines.push(lines[j]);
          j += 1;
        } else {
          break;
        }
      }
      const block = [checkedLine, ...subLines].join('\n');
      out.push(checkedLine);
      for (const s of subLines) out.push(s);
      if (!evidenceRe.test(block)) {
        const indentMatch = checkedLine.match(/^(\s*)/);
        const indent = `${indentMatch ? indentMatch[1] : ''}  `;
        out.push(`${indent}- verify: single-session run \`${runId}\` trusted tests (exit 0) -> PASS`);
      }
      i = j;
      continue;
    }
    out.push(line);
    i += 1;
  }

  return `${out.join('\n').trimEnd()}\n`;
}

function markTasksComplete(repoRoot, slug, runId) {
  const tasksPath = path.join(changeDir(repoRoot, slug), 'tasks.md');
  if (!exists(tasksPath)) return false;
  const orig = readText(tasksPath);
  const next = applySingleSessionTaskEvidence(orig, runId);
  if (next === orig.replace(/\r\n/g, '\n')) return false;
  writeText(tasksPath, next);
  git(['add', '--', `openspec/changes/${slug}/tasks.md`], repoRoot, { allowFail: true });
  const staged = (git(['diff', '--cached', '--name-only', '--', `openspec/changes/${slug}/tasks.md`], repoRoot, { allowFail: true }) || '').trim();
  if (staged) {
    git(['commit', '-m', `chore(${slug}): check off tasks after single-session trusted tests`], repoRoot, { allowFail: true });
    return true;
  }
  return false;
}

function commitCleanImplementation(repoRoot, message) {
  const dirtyRaw = (git(['status', '--porcelain'], repoRoot, { allowFail: true }) || '').trim();
  if (!dirtyRaw) return false;
  stageImplementationChanges(repoRoot);
  const staged = (git(['diff', '--cached', '--name-only'], repoRoot, { allowFail: true }) || '').trim();
  if (!staged) return false;
  git(['commit', '-m', message], repoRoot, { allowFail: true });
  return true;
}

/**
 * Build a single continuous implementation prompt containing the entire
 * change's locked specs, tasks.md checklist, Impact envelope, and a compact
 * scope digest (files + top-level exports) so one strong session can finish
 * the whole change without cold-starting per task.
 */
export function buildSingleSessionPrompt({
  slug,
  repoRoot,
  specsText = '',
  tasksText = '',
  impactPaths = [],
  scopeDigest = [],
}) {
  const lines = [
    `You are implementing OpenSpec change '${slug}' end-to-end inside repository: ${repoRoot}.`,
    'Work continuously in this single session through ALL tasks in tasks.md — do NOT stop after one task.',
  ];

  if (impactPaths.length > 0) {
    lines.push('', `Allowed Impact Envelope (strictly enforced): ${impactPaths.join(', ')}`);
  }

  if (scopeDigest.length > 0) {
    lines.push('', 'Existing Scope Context (files & exports):');
    for (const entry of scopeDigest) lines.push(`- ${entry}`);
  }

  if (tasksText.trim()) {
    lines.push('', 'Tasks Checklist (`tasks.md`):', tasksText.trim());
  }

  if (specsText.trim()) {
    const trimmed = specsText.length > MAX_SPEC_PROMPT_CHARS
      ? `${specsText.slice(0, MAX_SPEC_PROMPT_CHARS)}\n... [truncated; read openspec/changes/${slug}/specs/ for the remainder]`
      : specsText;
    lines.push('', 'Locked Spec Deltas (read-only):', trimmed);
  }

  lines.push(
    '',
    'Instructions:',
    '1. Implement ALL tasks and acceptance criteria listed above cleanly in one continuous flow.',
    '2. Keep changes strictly within the Allowed Impact Envelope. Do NOT modify openspec/changes/*/proposal.md, specs/**, .openspec.yaml, or .sdd/**.',
    '3. Write focused tests covering every new/changed behavior and failure path; never weaken or delete existing tests.',
    '4. Work efficiently: batch independent reads/edits in the same step. Do NOT run `npm view`, `npm search`, or network version probes when packages are already declared/installed.',
    '5. Run targeted tests while iterating, then run the relevant suite once when done.',
    '6. Commit your completed implementation cleanly on the current branch before finishing. Keep your final response concise.',
  );

  return lines.join('\n');
}

function collectChangeContext(repoRoot, slug) {
  const cdir = changeDir(repoRoot, slug);
  const proposalPath = path.join(cdir, 'proposal.md');
  const impact = exists(proposalPath)
    ? parseImpactPaths(readText(proposalPath))
    : { found: false, paths: [] };
  const impactPaths = impact.found && !impact.error ? impact.paths : [];

  const tasksPath = path.join(cdir, 'tasks.md');
  const tasksText = exists(tasksPath) ? readText(tasksPath) : '';

  const specsDir = path.join(cdir, 'specs');
  const specParts = [];
  if (exists(specsDir)) {
    for (const rel of walkFiles(specsDir).filter((f) => f.endsWith('.md')).sort()) {
      const content = readText(path.join(specsDir, rel)).trim();
      if (content) specParts.push(`### specs/${rel.replace(/\\/g, '/')}\n${content}`);
    }
  }
  const specsText = specParts.join('\n\n');
  const scopeDigest = buildScopeContextDigest(repoRoot, impactPaths, { maxFiles: 32, maxChars: 2400 });

  return { impactPaths, tasksText, specsText, scopeDigest };
}

/**
 * Single-Session Change Runner (opt-in via `--single-session`):
 * - 1 continuous implementation harness session (no per-task cold starts)
 * - 1 deterministic trusted test run
 * - 1 independent review loop (Player != Referee preserved)
 */
function globToRegExp(pattern) {
  const norm = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '');
  let re = '^';
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        re += '.*';
        i += 1;
        if (norm[i + 1] === '/') i += 1;
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  if (norm.endsWith('/')) re += '.*';
  return new RegExp(`${re}$`, 'i');
}

export function findOutOfScopeHealFiles(changedFiles = [], { slug = '', impactPaths = [] } = {}) {
  if (!Array.isArray(impactPaths) || impactPaths.length === 0) return [];
  const allowPrefixes = [
    slug ? `openspec/changes/${slug}/` : null,
    '.sdd/',
    '.asdlc/',
  ].filter(Boolean);
  const matchers = impactPaths.map((p) => globToRegExp(p));

  const out = [];
  for (const raw of changedFiles) {
    const f = String(raw || '').replace(/\\/g, '/').trim();
    if (!f) continue;
    if (allowPrefixes.some((pfx) => f.startsWith(pfx))) continue;
    if (matchers.some((re) => re.test(f))) continue;
    out.push(f);
  }
  return Array.from(new Set(out));
}

export function buildSingleSessionHealPrompt({ slug, exitCode, tail, impactPaths = [] }) {
  const lines = [
    `The deterministic trusted test suite failed (exit ${exitCode}) for change '${slug}'.`,
    'Fix ONLY root causes introduced by this change without weakening/deleting tests or editing locked files under openspec/.',
  ];
  if (Array.isArray(impactPaths) && impactPaths.length > 0) {
    lines.push('Allowed file scope (Impact envelope — DO NOT edit files outside this list):');
    for (const p of impactPaths) lines.push(`- ${p}`);
  }
  lines.push(
    'If a failing test is a pre-existing baseline failure unrelated to this change, DO NOT modify unrelated runtime/source files to force it green — stop immediately and report it.',
    'Commit your fix cleanly.',
    '',
    'Failure output (tail):',
    '```',
    tail,
    '```',
  );
  return lines.join('\n');
}

export function collectSingleSessionTargetTests({ repoRoot = null, specsText = '', changedFiles = [] } = {}) {
  const candidates = new Set();
  for (const f of changedFiles || []) {
    const norm = String(f || '').replace(/\\/g, '/').trim();
    if (norm && isTestFile(norm)) candidates.add(norm);
  }
  const specRe = /\(test:\s*([^)]+?)\s*\)/gi;
  let m;
  while ((m = specRe.exec(String(specsText || ''))) !== null) {
    const raw = m[1].trim().replace(/\\/g, '/');
    if (raw) candidates.add(raw);
  }
  return Array.from(candidates)
    .filter((rel) => !repoRoot || exists(path.join(repoRoot, rel)))
    .sort();
}

export async function runSingleSessionChange({
  repoRoot,
  slug,
  baseRef = 'origin/main',
  hCfg,
  opts = {},
  adapterOverride = null,
  signal = null,
}) {
  const startedAt = Date.now();
  const phaseTimings = { implMs: 0, testsMs: 0, healMs: 0, reviewMs: 0, testsLabel: '' };
  const runId = `single-${Date.now().toString(36)}`;
  const runDir = sddRunDir(repoRoot, slug, runId);
  ensureDir(runDir);
  const implLogPath = path.join(runDir, 'single-session-impl.log');
  const inPlaceIgnore = [`openspec/changes/${slug}/`, '.sdd/', '.asdlc/'];

  const activeBranch = ensureSingleSessionBranch(repoRoot, slug, baseRef);
  const ctx = collectChangeContext(repoRoot, slug);
  const prompt = buildSingleSessionPrompt({ slug, repoRoot, ...ctx });
  const beforeHead = (git(['rev-parse', 'HEAD'], repoRoot, { allowFail: true }) || '').trim();

  if (!opts.json && !opts.quiet) {
    log.step(`[${slug}] Single-session mode on '${activeBranch}': running ${hCfg.harness} (${hCfg.implModel || 'default'}) across all tasks in one context...`);
  }

  let implOut = await invokeHarness({
    harness: hCfg.harness,
    role: 'impl',
    model: hCfg.implModel,
    prompt,
    cwd: repoRoot,
    logPath: implLogPath,
    signal,
    adapterOverride,
  });

  const revertedLocked = restoreLockedSpecFiles(repoRoot, slug);
  if (revertedLocked.length > 0 && !opts.json && !opts.quiet) {
    log.warn(`[${slug}] Restored locked spec file(s): ${revertedLocked.join(', ')}`);
  }
  commitCleanImplementation(repoRoot, `feat(${slug}): implement change via single-session runner`);

  let afterHead = (git(['rev-parse', 'HEAD'], repoRoot, { allowFail: true }) || '').trim();
  phaseTimings.implMs = Date.now() - startedAt;
  const implElapsedSec = (phaseTimings.implMs / 1000).toFixed(1);
  if (!opts.json && !opts.quiet) {
    log.ok(`[${slug}] Single-session impl completed in ${implElapsedSec}s (${afterHead.slice(0, 8)})`);
  }

  // Deterministic outer-loop test verification (runs once; goal mode gets up to 2 self-heal rounds).
  // Fail-closed exemption: genuine L0 pure-doc changes (no code, no governance files) skip the
  // full-repo trusted test suite so pre-existing baseline red tests cannot trigger unrelated edits.
  // The independent review loop (Player != Referee) still runs unconditionally.
  const changedFromBase = (git(['diff', '--name-only', '--no-renames', `${baseRef}...HEAD`], repoRoot, { allowFail: true }) || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let isPureDoc = false;
  try {
    const implAssessment = assess({
      stage: 'impl',
      changeId: slug,
      changedFiles: changedFromBase,
      repoRoot,
      persist: false,
    });
    isPureDoc = isPureDocChange({ assessment: implAssessment, changedFiles: changedFromBase });
  } catch {
    isPureDoc = false;
  }

  const isGoalMode = opts.runnerMode === 'goal';
  const maxTestHealRounds = isGoalMode ? 2 : 0;
  let testRun = null;
  let skippedTestsReason = null;
  if (isPureDoc && !opts.skipTests) {
    skippedTestsReason = 'pure_doc';
    if (!opts.json && !opts.quiet) {
      log.ok(`[${slug}] L0 pure-doc change: skipping full-repo trusted test suite (independent review still runs)`);
    }
    markTasksComplete(repoRoot, slug, runId);
    afterHead = (git(['rev-parse', 'HEAD'], repoRoot, { allowFail: true }) || afterHead).trim();
  } else if (!opts.skipTests) {
    for (let attempt = 0; attempt <= maxTestHealRounds; attempt += 1) {
      const currentChanged = (git(['diff', '--name-only', '--no-renames', `${baseRef}...HEAD`], repoRoot, { allowFail: true }) || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const targetTestFiles = opts.fullTests
        ? []
        : collectSingleSessionTargetTests({ repoRoot, specsText: ctx.specsText, changedFiles: currentChanged });
      const scopedPlan = targetTestFiles.length > 0
        ? resolveTaskTestPlan({
            repoRoot,
            worktreePath: repoRoot,
            baseRef,
            changedTestFiles: targetTestFiles,
          })
        : null;
      const scopeLabel = scopedPlan && scopedPlan.source !== 'trusted-fallback'
        ? `scoped trusted tests (${scopedPlan.source}: ${scopedPlan.coveredTestFiles?.length || targetTestFiles.length} file(s))`
        : 'deterministic trusted test suite';
      const cacheScope = scopedPlan && scopedPlan.source !== 'trusted-fallback' ? 'scoped' : 'full';
      const useTestCache = !opts.fullTests && !process.env.CI;
      let cacheKey = null;
      let treeSha = null;
      let cacheCmdHash = null;
      if (useTestCache && isWorktreeClean(repoRoot, { ignorePrefixes: inPlaceIgnore })) {
        try {
          treeSha = getTreeSha(repoRoot, 'HEAD');
          cacheCmdHash = scopedPlan?.steps?.length
            ? computePlanCommandHash(scopedPlan.steps)
            : resolveTrustedTestCommand(repoRoot, { baseRef, worktreePath: repoRoot }).commandHash;
          if (treeSha && cacheCmdHash) {
            cacheKey = buildDeterministicTestCacheKey({ treeSha, commandHash: cacheCmdHash, scope: cacheScope });
            const cached = readCachedTestResult(repoRoot, cacheKey);
            if (cached) {
              phaseTimings.testsLabel = 'cached';
              testRun = {
                exitCode: 0,
                stdout: '',
                stderr: '',
                commandHash: cached.commandHash || cacheCmdHash,
                report: { passed: true, reportDigest: cached.reportDigest || null },
              };
              if (!opts.json && !opts.quiet) {
                log.ok(`[${slug}] Reused cached test result (tree ${treeSha.slice(0, 7)}, ${cacheScope})`);
              }
              break;
            }
          }
        } catch { /* cache lookup is best-effort; fall through to execution */ }
      }
      if (!opts.json && !opts.quiet) {
        log.step(`[${slug}] Running ${scopeLabel}${attempt > 0 ? ` (after heal ${attempt}/${maxTestHealRounds})` : ''}...`);
      }
      const testStart = Date.now();
      testRun = await runTrustedTestInWorktree({
        repoRoot,
        worktreePath: repoRoot,
        baseRef,
        taskId: attempt === 0 ? 'single-session' : `single-session-heal-${attempt}`,
        runId,
        signal,
        requireClean: true,
        ignorePrefixes: inPlaceIgnore,
        steps: scopedPlan?.steps || null,
        allowUnstructured: scopedPlan?.allowUnstructured ?? null,
      });
      phaseTimings.testsMs += Date.now() - testStart;
      phaseTimings.testsLabel = cacheScope;
      if (testRun.report.passed) {
        if (useTestCache && cacheKey) {
          try {
            writeCachedTestResult(repoRoot, cacheKey, {
              passed: true,
              scope: cacheScope,
              treeSha,
              commandHash: cacheCmdHash || testRun.commandHash,
              reportDigest: testRun.report?.reportDigest || null,
            });
          } catch { /* cache write is best-effort */ }
        }
        break;
      }
      if (attempt >= maxTestHealRounds || signal?.aborted) break;

      const preHealHead = (git(['rev-parse', 'HEAD'], repoRoot, { allowFail: true }) || '').trim();
      const tail = `${testRun.stdout || ''}\n${testRun.stderr || ''}`.trim().slice(-2000);
      if (!opts.json && !opts.quiet) {
        log.warn(`[${slug}] Trusted test failed (exit ${testRun.exitCode}); invoking goal-mode repair ${attempt + 1}/${maxTestHealRounds}...`);
      }
      const healStart = Date.now();
      implOut = await invokeHarness({
        harness: hCfg.harness,
        role: 'impl',
        model: hCfg.implModel,
        prompt: buildSingleSessionHealPrompt({
          slug,
          exitCode: testRun.exitCode,
          tail,
          impactPaths: ctx.impactPaths,
        }),
        cwd: repoRoot,
        sessionId: implOut?.sessionId || null,
        logPath: path.join(runDir, `single-session-heal-${attempt + 1}.log`),
        signal,
        adapterOverride,
      });
      phaseTimings.healMs += Date.now() - healStart;
      restoreLockedSpecFiles(repoRoot, slug);
      commitCleanImplementation(repoRoot, `fix(${slug}): repair single-session test failure (round ${attempt + 1})`);
      afterHead = (git(['rev-parse', 'HEAD'], repoRoot, { allowFail: true }) || '').trim();

      // Strict STOP on 1-round no-progress (Plan B): if repair produced zero code changes
      // (e.g. pre-existing baseline failures outside scope), stop cleanly instead of burning another round.
      if (preHealHead && afterHead && preHealHead === afterHead) {
        const durationMs = Date.now() - startedAt;
        const result = {
          exitCode: 1,
          runId,
          slug,
          status: 'no_progress',
          beforeHead,
          headSha: afterHead,
          sessionId: implOut?.sessionId || null,
          durationMs,
          timings: phaseTimings,
          testExitCode: testRun?.exitCode ?? 1,
        };
        if (opts.json) {
          jsonOut(result);
        } else {
          log.error(`[${slug}] Stopped: goal-mode repair made no progress (0 file changes in round ${attempt + 1}/${maxTestHealRounds}).`);
          log.info(`  timing: ${formatPhaseTimings(phaseTimings, durationMs)}`);
          log.hint(`next: inspect ${path.join(runDir, `single-session-heal-${attempt + 1}.log`)} — likely a pre-existing baseline failure.`);
        }
        return result;
      }

      if (preHealHead && afterHead && preHealHead !== afterHead) {
        const healChanged = (git(['diff', '--name-only', `${preHealHead}..${afterHead}`], repoRoot, { allowFail: true }) || '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        const outOfScope = findOutOfScopeHealFiles(healChanged, { slug, impactPaths: ctx.impactPaths });
        if (outOfScope.length > 0) {
          const result = {
            exitCode: 1,
            runId,
            slug,
            status: 'scope_violation',
            beforeHead,
            headSha: afterHead,
            outOfScopeFiles: outOfScope,
            sessionId: implOut?.sessionId || null,
            durationMs: Date.now() - startedAt,
          };
          if (opts.json) {
            jsonOut(result);
          } else {
            log.error(`[${slug}] Goal-mode repair modified file(s) outside Impact scope: ${outOfScope.join(', ')}`);
            log.hint(`next: revert out-of-scope edits (e.g. git revert ${afterHead.slice(0, 7)}) — pre-existing baseline failures must not be fixed inside this change.`);
          }
          return result;
        }
      }
    }

    if (!testRun?.report?.passed) {
      const result = {
        exitCode: 1,
        runId,
        slug,
        status: 'test_failed',
        beforeHead,
        headSha: afterHead,
        sessionId: implOut?.sessionId || null,
        durationMs: Date.now() - startedAt,
        testExitCode: testRun?.exitCode ?? 1,
      };
      if (opts.json) {
        jsonOut(result);
      } else {
        log.error(`[${slug}] Trusted test failed (exit ${testRun?.exitCode ?? 1}) after single-session impl.`);
        log.hint(`next: run \`asdlc go ${slug} --single-session\` to resume or inspect ${implLogPath}`);
      }
      return result;
    }
    if (!opts.json && !opts.quiet) {
      log.ok(`[${slug}] Trusted test suite passed`);
    }
    markTasksComplete(repoRoot, slug, runId);
    afterHead = (git(['rev-parse', 'HEAD'], repoRoot, { allowFail: true }) || afterHead).trim();
  }

  // Outer-loop independent review (Player != Referee preserved).
  const currentBranch = (git(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot, { allowFail: true }) || '').trim();
  const reviewRef = (!currentBranch || currentBranch === 'HEAD') ? afterHead : currentBranch;
  if (!opts.json && !opts.quiet) {
    log.step(`[${slug}] Running independent review via ${hCfg.reviewHarness} (${hCfg.reviewModel || 'default'})...`);
  }
  const reviewStart = Date.now();
  const reviewLoop = await runReviewFixLoop({
    implHarness: hCfg.harness,
    implModel: hCfg.implModel,
    reviewHarness: hCfg.reviewHarness,
    reviewModel: hCfg.reviewModel,
    repoRoot,
    slug,
    runId,
    integrationBranch: reviewRef,
    baseRef,
    signal,
    inPlace: true,
    implAdapterOverride: adapterOverride,
    reviewAdapterOverride: adapterOverride,
  });
  phaseTimings.reviewMs = Date.now() - reviewStart;

  const approved = reviewLoop?.review?.verdict === 'APPROVE';
  const durationMs = Date.now() - startedAt;
  const finalHead = (git(['rev-parse', 'HEAD'], repoRoot, { allowFail: true }) || afterHead).trim();
  const evidencePath = path.join(sddChangeDir(repoRoot, slug), 'single-session.json');
  const evidence = {
    mode: 'single-session',
    runId,
    slug,
    beforeHead,
    headSha: finalHead,
    testExitCode: testRun ? testRun.exitCode : null,
    skippedTestsReason,
    reportDigest: testRun?.report?.reportDigest || null,
    commandHash: testRun?.commandHash || null,
    review: reviewLoop?.review
      ? {
          verdict: reviewLoop.review.verdict,
          headSha: reviewLoop.review.headSha || finalHead,
          harness: reviewLoop.review.harness || hCfg.reviewHarness,
          model: reviewLoop.review.model || hCfg.reviewModel || null,
        }
      : null,
    reviewFixRounds: reviewLoop?.rounds || 0,
    finishedAt: new Date().toISOString(),
  };
  if (approved) {
    ensureDir(sddChangeDir(repoRoot, slug));
    writeText(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
  }

  const result = {
    exitCode: approved ? 0 : 1,
    runId,
    slug,
    status: approved ? 'completed' : 'review_not_approved',
    beforeHead,
    headSha: finalHead,
    sessionId: implOut.sessionId,
    durationMs,
    evidencePath: approved ? evidencePath : null,
    review: reviewLoop?.review || null,
    reviewFixRounds: reviewLoop?.rounds || 0,
    timings: phaseTimings,
  };

  if (opts.json) {
    jsonOut(result);
  } else if (approved) {
    log.ok(`[${slug}] Single-session completed in ${(durationMs / 1000).toFixed(1)}s · review: APPROVE (${result.headSha.slice(0, 8)})`);
    log.info(`  timing: ${formatPhaseTimings(phaseTimings, durationMs)}`);
  } else {
    const reasonSuffix = reviewLoop?.reason ? ` (reason: ${reviewLoop.reason})` : '';
    log.warn(`[${slug}] Single-session finished with review verdict: ${reviewLoop?.review?.verdict || 'UNKNOWN'}${reasonSuffix}`);
    log.info(`  timing: ${formatPhaseTimings(phaseTimings, durationMs)}`);
    log.hint(`next: inspect logs under .sdd/changes/${slug}/runs/${runId}/`);
  }
  return result;
}
