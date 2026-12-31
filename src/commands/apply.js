import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Option } from 'commander';
import { exists, readText, writeText, upsertYamlKey } from '../lib/fs.js';
import { changeDir, openspecDir, resolveRepoRoot, resolveTasksYamlPath, sddChangeDir, sddRunDir } from '../lib/paths.js';
import { requireRepo, toChangeSlug, requireAgentRuntime, jsonOut } from '../lib/cliutil.js';
import { lastCommitTouching, git, gitPush, resolveDefaultBranch, headSha } from '../lib/git.js';
import { fail } from '../lib/errors.js';
import { log } from '../lib/log.js';
import { createApplyTui } from '../lib/tui.js';
import { printGateReport } from '../lib/tui.js';
import { isSinglePrLevel, isImplEscalatedSinglePr, readEffectiveLevel, resolveTopology } from '../lib/level.js';
import { resolveWorkflowMode, resolveRunnerMode, resolveHarnessConfig } from '../lib/config.js';
import { changeLockedPaths, loadPolicy } from '../lib/policy.js';
import { runChangeDag } from '../run/runner.js';
import { createHarnessExecutor, runReviewFixLoop, probeHarness, invokeHarness, invokeHarnessWithTransientRetry, harnessQuotaPauseReason } from '../run/harness.js';
import { DEFAULT_TASK_TIMEOUT_MS, DEFAULT_EXECUTOR_VERIFICATION_GRACE_MS } from '../run/process.js';
import { parseTasksYaml, parseImpactPaths, renderTasksMdProjection } from '../run/tasks-schema.js';
import { runTrustedTestInWorktree } from '../run/testing.js';
import { createTaskWorktree, removeTaskWorktree, checkWorktreeScope, mergeTaskNoFf } from '../run/worktree.js';
import { assertCleanWorktree } from '../lib/preflight.js';
import { repairChangeState } from '../lib/contracts.js';
import { loadLedger, deriveState, appendEvent } from '../run/ledger.js';
import { computePlanDrift, renderPlanDriftSummary } from '../run/plan-evolution.js';
import { generateTasksYamlFromSpecs } from '../run/planner.js';
import { runSingleSessionChange } from '../run/single-session.js';
import { assess, loadLatestAssessment } from '../assess/index.js';
import {
  triagePullRequest,
  checkAntiThrashingCircuitBreaker,
  buildThreadResolutionPlan,
} from '../lib/triage.js';
import { recordEvent } from '../lib/telemetry.js';
import { generateTasksFromSpecs } from '../lib/tasks-gen.js';
import { parseTaskItems } from '../lib/tdd.js';
import { createForgeAdapter } from '../lib/forge/index.js';
import { createPR, stageImplementationChanges } from './pr.js';
import { runVerify } from './verify.js';
import {
  changeMetadataPaths,
  managedChangeMetaPaths,
  listDirtyManagedMetaFiles,
  syncChangeMetadataBeforeReview,
  prepareAutoPrWorkspace,
  preparePrFixWorktree,
  snapshotChangeSddState,
  restoreChangeSddState,
} from './apply/metadata-sync.js';
import {
  restoreProtectedPrFixPaths,
  loadPrCommitMessages,
  formatFindingSnippet,
  formatTriageSummaryLine,
  printTriageThreads,
  partitionAdvisoryByImpact,
  NON_AUTO_REPAIRABLE_VERIFY_CHECKS,
  selectAutoRepairableVerifyFailures,
  buildVerifyRepairPrompt,
  revertOutOfScopeFixPaths,
} from './apply/pr-fix-helpers.js';

export {
  syncChangeMetadataBeforeReview,
  prepareAutoPrWorkspace,
  restoreProtectedPrFixPaths,
  NON_AUTO_REPAIRABLE_VERIFY_CHECKS,
  selectAutoRepairableVerifyFailures,
  buildVerifyRepairPrompt,
  revertOutOfScopeFixPaths,
};

/**
 * M4 runtime risk escalation check (goal -> guided): re-assesses the change's risk tier
 * and accumulated integration diff at each wave boundary. Returns { escalate, reason }
 * when the change has reached a risk tier (or diff size) that forbids `goal` mode.
 * Advisory: any internal failure is treated as no-escalation; deterministic gates still
 * protect the run (SDD §6 legality matrix).
 */
/**
 * Convert a harness quota/rate-limit failure into a recorded pause with an explicit
 * stage reason (`harness_quota_exceeded:<stage>[:<harness>]`) and stop the pipeline.
 */
function pauseOnHarnessQuota({ err, repoRoot, slug, runId, opts = {}, res = null }) {
  const reason = harnessQuotaPauseReason(err);
  if (!reason) return null;
  if (!opts.json) {
    log.error(`[${slug}] ${err?.message || reason}`);
  }
  appendEvent(repoRoot, slug, {
    runId: runId || res?.runId || null,
    type: 'run.paused',
    payload: {
      reason,
      stage: err?.stage || null,
      harness: err?.harness || null,
      detail: err?.detail || err?.message || null,
    },
  });
  if (res) {
    res.status = 'paused';
    res.pausedReason = reason;
    res.stageError = err?.message || reason;
  }
  return reason;
}

function createMidRunRiskCheck(repoRoot, slug, baseBranch) {
  return async ({ mergedCount }) => {
    try {
      // Only escalate mid-run when an explicit diff_escalation_lines cap is configured in policy.
      // Governance level/confidence controls PR & approval gates, not goal-mode execution.
      if (mergedCount > 0) {
        const pol = loadPolicy(repoRoot, { baseRef: baseBranch });
        const limit = Number(pol?.runner?.diff_escalation_lines);
        if (Number.isFinite(limit) && limit > 0) {
          const events = loadLedger(repoRoot, slug);
          const state = deriveState(events);
          const intBranch = state.run.integrationBranch;
          if (intBranch) {
            const stat = git(['diff', '--numstat', `${baseBranch}..${intBranch}`], repoRoot, { allowFail: true }) || '';
            const totalLines = stat.split(/\r?\n/).filter(Boolean).reduce((acc, l) => {
              const m = l.split(/\t/);
              return acc + (Number(m[0]) || 0) + (Number(m[1]) || 0);
            }, 0);
            if (totalLines > limit) {
              return { escalate: true, reason: `risk_escalated_to_guided:diff_lines_${totalLines}` };
            }
          }
        }
      }
      return { escalate: false };
    } catch {
      return { escalate: false };
    }
  };
}

// Guard before implementing: the spec must be APPROVED on the target branch
// (i.e. the Spec PR has been merged into targetBranch, locking proposal.md & specs/**).
export function applyGuard(changeId, opts = {}) {
  const repoRoot = requireRepo(opts);
  const slug = toChangeSlug(changeId);
  const cdir = changeDir(repoRoot, slug);
  if (!exists(cdir)) fail(`change '${slug}' not found`);

  const metaPath = path.join(cdir, '.openspec.yaml');
  let meta = {};
  if (exists(metaPath)) {
    const text = readText(metaPath);
    const sha = text.match(/^\s*specSha:\s*['"]?([^\s'"]+)['"]?\s*$/m);
    const status = text.match(/^\s*status:\s*['"]?([^\s'"]+)['"]?\s*$/m);
    const tb = text.match(/^\s*targetBranch:\s*['"]?([^\s'"]+)['"]?\s*$/m);
    const apr = text.match(/^\s*autoPr:\s*['"]?([^\s'"]+)['"]?\s*$/m);
    const lvl = text.match(/^\s*level:\s*['"]?([^\s'"]+)['"]?\s*$/m);
    const wm = text.match(/^\s*workflowMode:\s*['"]?([^\s'"]+)['"]?\s*$/m);
    const pr = text.match(/^\s*prUrl:\s*['"]?([^\s'"]+)['"]?\s*$/m);
    meta = {
      specSha: sha ? sha[1] : null,
      status: status ? status[1] : null,
      targetBranch: tb ? tb[1] : null,
      autoPr: apr ? apr[1] : null,
      level: lvl ? lvl[1].toUpperCase() : null,
      workflowMode: wm ? wm[1].toLowerCase() : null,
      prUrl: pr ? pr[1] : null,
    };
  }

  const branch = opts.targetBranch
    ?? opts.protectedBranch
    ?? meta.targetBranch
    ?? resolveDefaultBranch(repoRoot);

  const resolvedMode = resolveWorkflowMode({ cliMode: opts.mode, repoRoot, baseRef: branch });
  const locked = changeLockedPaths(slug);

  const levelInfo = readEffectiveLevel(repoRoot, slug, { baseRef: branch });
  if (levelInfo?.tampered) {
    fail(`cannot apply '${slug}': declared level in .openspec.yaml (${levelInfo.declaredLevel}) is lower than recorded history (${levelInfo.maxHistoryLevel}). Manual level downgrading is strictly forbidden.`, {
      code: 'LEVEL_TAMPERED',
      hint: 'Revert unauthorized level edits in .openspec.yaml or raise a system rule fix.'
    });
  }

  let effectiveLevel = levelInfo?.effectiveLevel || meta.level || null;
  let effectiveConfidence = null;
  let effectiveMandatoryHumanReview = false;
  const agentAssessPath = path.join(cdir, '.agent-assess.json');
  if (meta.level && (exists(agentAssessPath) || levelInfo?.maxHistoryLevel)) {
    const assessment = assess({
      stage: 'spec',
      changeId: slug,
      repoRoot,
      mode: resolvedMode,
      // --from-pr triage must be read-only; it must not dirty governance metadata.
      persist: !opts.fromPr
    });
    effectiveConfidence = assessment.risk?.confidence || null;
    effectiveMandatoryHumanReview = Boolean(assessment.governance?.mandatory_human_review);
    const assessedLevel = assessment.risk.level;
    const rank = { L0: 0, L1: 1, L2: 2, L3: 3 };
    if ((rank[assessedLevel] ?? 0) > (rank[effectiveLevel] ?? 0)) {
      effectiveLevel = assessedLevel;
      if (!opts.fromPr && exists(metaPath)) {
        let metaText = readText(metaPath);
        metaText = upsertYamlKey(metaText, 'level', effectiveLevel);
        metaText = upsertYamlKey(metaText, 'workflowMode', assessment.governance.workflow_mode);
        writeText(metaPath, metaText);
      }
    }
  }

  const emit = (fn, msg) => { if (!opts.fromPr && !opts.json && !opts.quiet) fn(msg); };
  const escalatedInImplMeta = exists(metaPath) && /^\s*escalatedInImpl:\s*['"]?true['"]?\s*$/mi.test(readText(metaPath));
  const escalatedInImpl = isImplEscalatedSinglePr(repoRoot, slug, { escalatedInImpl: escalatedInImplMeta });
  const isSinglePr = resolvedMode !== 'spec-first' && (
    escalatedInImpl
    || (isSinglePrLevel(effectiveLevel) && meta.workflowMode !== 'spec-first')
  );
  let approvedSha = null;

  if (isSinglePr) {
    // For L0 / L1, Single PR mode allows direct local implementation.
    // Transition to ready_for_impl automatically if drafting.
    if (meta.status !== 'ready_for_impl' && exists(metaPath)) {
      if (!opts.fromPr) {
        let metaText = readText(metaPath);
        metaText = upsertYamlKey(metaText, 'status', 'ready_for_impl');
        writeText(metaPath, metaText);
      }
      emit(log.ok, `${slug}: marked status=ready_for_impl (no separate Spec PR in Single-PR mode; human sign-off happens on the final PR)`);
    }
    emit(log.ok, `${slug}: governance level is ${effectiveLevel} (Single PR mode: direct local implementation permitted)`);
  } else {
    // L2 / L3 Two-phase Spec-first flow
    // 2. Multi-tenant path-isolated approval detection
    // Query ONLY commits touching this change's own directory on target branch
    approvedSha = lastCommitTouching(repoRoot, branch, locked);
    if (!approvedSha && branch) {
      const remoteRef = branch.includes('/') ? branch : `origin/${branch}`;
      const [remote, ...rest] = remoteRef.split('/');
      const remoteBranch = rest.join('/');
      if (remoteRef !== branch) {
        approvedSha = lastCommitTouching(repoRoot, remoteRef, locked);
      }
      if (!approvedSha && remote && remoteBranch) {
        git(['fetch', '--quiet', remote, remoteBranch], repoRoot, { allowFail: true });
        approvedSha = lastCommitTouching(repoRoot, remoteRef, locked);
      }
    }

    if (!approvedSha) {
      fail(`'${slug}' is not approved yet (no Spec PR for this change merged into ${branch})`, {
        code: 'NOT_APPROVED',
        hint: meta.prUrl
          ? `This change already has a PR (${meta.prUrl}) but no Spec approval on ${branch}. Merge a Spec PR into ${branch} first via \`asdlc pr ${changeId} ${branch}\`. If this Implementation PR legitimately escalated in-place from L0/L1, restore \`escalatedInImpl: "true"\` in .openspec.yaml and re-run.`
          : `open a Spec PR via \`asdlc pr ${changeId} ${branch}\` and merge it before implementing`,
      });
    }

    // 3. Local working tree tamper check: locked paths must not have uncommitted edits
    const dirty = (git(['status', '--porcelain', '--', ...locked], repoRoot, { allowFail: true }) ?? '').trim();
    if (dirty) {
      fail(`cannot apply '${slug}': locked spec paths have uncommitted local modifications:\n${dirty}`, {
        code: 'SPEC_DIRTY',
        hint: 'commit or stash your spec modifications before proceeding with implementation',
      });
    }

    // 4. Content-level Git-anchored zero-diff invariant:
    // The local spec content MUST match the approved version on the target branch
    const diff = (git(['diff', approvedSha, '--', ...locked], repoRoot, { allowFail: true }) ?? '').trim();
    if (diff) {
      fail(`'${slug}' spec differs from the approved version on ${branch} (${approvedSha.slice(0, 8)}):\n${diff.slice(0, 300)}`, {
        code: 'SPEC_DIFFERS_FROM_APPROVED',
        hint: `spec was modified after approval. Merge latest ${branch} or revert unauthorized spec changes.`,
      });
    }

    // 5. Automatic state transition: PR Merge is the single source of truth for approval!
    // If the spec is physically merged on the target branch with 0 diff, automatically transition to ready_for_impl
    if (meta.status !== 'ready_for_impl' || meta.specSha !== approvedSha) {
      if (exists(metaPath) && !opts.fromPr) {
        let metaText = readText(metaPath);
        metaText = upsertYamlKey(metaText, 'specSha', approvedSha);
        metaText = upsertYamlKey(metaText, 'status', 'ready_for_impl');
        if (effectiveLevel && effectiveLevel !== meta.level) {
          metaText = upsertYamlKey(metaText, 'level', effectiveLevel);
          metaText = upsertYamlKey(metaText, 'workflowMode', 'spec-first');
        }
        writeText(metaPath, metaText);
      }
      emit(log.ok, `${slug}: recognized PR approval on ${branch} (synced state to ready_for_impl @ ${approvedSha.slice(0, 8)})`);
    }
  }

  // 6. Explicit Auto-PR Delegation Handling
  if (!opts.fromPr && opts.autoPr !== undefined && exists(metaPath)) {
    let metaText = readText(metaPath);
    metaText = upsertYamlKey(metaText, 'autoPr', opts.autoPr ? 'true' : 'false', { quote: false });
    writeText(metaPath, metaText);
  }

  if (!opts.fromPr && opts.targetBranch && exists(metaPath)) {
    let metaText = readText(metaPath);
    metaText = upsertYamlKey(metaText, 'targetBranch', opts.targetBranch);
    writeText(metaPath, metaText);
  }

  // 7. Tasks checklist presence (auto-compile from spec ACs if missing)
  const tasksPath = path.join(cdir, 'tasks.md');
  if (!exists(tasksPath) && !opts.fromPr) {
    const gen = generateTasksFromSpecs(repoRoot, slug);
    if (gen.generated) {
      emit(log.ok, `auto-generated tasks.md (${gen.taskCount} TDD tasks from ${gen.acCount} spec AC(s))`);
    } else {
      fail(`'${slug}' missing tasks.md`, {
        code: 'TASKS_MISSING',
        hint: 'author tasks.md with TDD verification tasks (or add AC<n>: ... (test: <path>) to specs) before running apply',
      });
    }
  }

  if (effectiveConfidence === null) {
    try {
      const latest = loadLatestAssessment(repoRoot, slug);
      if (latest) {
        effectiveConfidence = latest.risk?.confidence || null;
        effectiveMandatoryHumanReview = Boolean(latest.governance?.mandatory_human_review);
      }
    } catch { /* ignore */ }
  }

  if (opts.concurrency !== undefined && (!Number.isInteger(opts.concurrency) || opts.concurrency < 1)) {
    fail(`Invalid --concurrency '${opts.concurrency}': must be a positive integer`, { code: 'INVALID_CONCURRENCY' });
  }

  const isAutoPr = opts.autoPr === true || (opts.autoPr === undefined && meta.autoPr === 'true');
  resolveRunnerMode({
    cliMode: opts.runnerMode,
    repoRoot,
    baseRef: branch,
    riskLevel: effectiveLevel,
    confidence: effectiveConfidence,
    mandatoryHumanReview: effectiveMandatoryHumanReview,
  });
  const shaDisplay = approvedSha ? ` (specSha: ${approvedSha.slice(0, 8)}, state: ready_for_impl)` : ` (state: ready_for_impl)`;
  emit(log.ok, `${slug} is READY FOR IMPLEMENTATION on ${branch}${shaDisplay}`);

  if (opts.fromPr) {
    const prRef = String(opts.fromPr).replace(/^#/, '');
    const prNum = Number(prRef);
    const forge = opts.forge || createForgeAdapter({ repoRoot });
    let prCtx = opts.prContext || null;
    if (!prCtx) {
      const fetched = forge.fetchThreads({ pr: prRef });
      for (const w of fetched.warnings || []) {
        emit(log.warn, w);
      }
      prCtx = {
        reviewThreads: fetched.reviewThreads || fetched.threads || [],
        issueComments: fetched.issueComments || [],
        reviews: fetched.reviews || [],
        reviewDecision: fetched.reviewDecision || null,
        headRefName: fetched.headRefName || null,
        headRefOid: fetched.headRefOid || null,
      };
    }
    const commitMessages = loadPrCommitMessages(repoRoot, branch, (msg) => emit(log.warn, msg));
    const triage = triagePullRequest(prCtx, { commitMessages });
    const proposalPathForFix = path.join(cdir, 'proposal.md');
    const impactPathsForFix = (() => {
      if (!exists(proposalPathForFix)) return null;
      const impact = parseImpactPaths(readText(proposalPathForFix));
      return impact.found && !impact.error && Array.isArray(impact.paths) && impact.paths.length > 0
        ? impact.paths
        : null;
    })();
    const advisoryScope = partitionAdvisoryByImpact({ triage, impactPaths: impactPathsForFix });
    const unresolvedThreads = [
      ...triage.actionableThreads,
      ...triage.suggestionThreads,
      ...triage.questionThreads,
    ];
    const breaker = checkAntiThrashingCircuitBreaker({
      currentRound: triage.round,
      maxRounds: triage.maxRounds,
      unresolvedThreads,
      changeId: slug,
      prNumber: Number.isFinite(prNum) ? prNum : null,
    });

    recordEvent('pr.triage', {
      stage: 'apply',
      change: slug,
      pr: prNum,
      reviewDecision: triage.reviewDecision || null,
      unaddressedThreads: triage.unaddressedCount,
      actionableThreads: triage.actionableThreads.length,
      suggestionThreads: triage.suggestionThreads.length,
      questionThreads: triage.questionThreads.length,
      actionableCount: triage.actionableThreads.length,
      questionCount: triage.questionThreads.length,
      suggestionCount: triage.suggestionThreads.length,
      round: triage.round,
      maxRounds: triage.maxRounds,
      circuitBreakerTripped: breaker.tripped,
    }, { repoRoot });

    if (opts.resolveThread) {
      const matchedThread = unresolvedThreads.find((t) => t.id === opts.resolveThread) || { id: opts.resolveThread };
      const plan = buildThreadResolutionPlan(matchedThread, {
        commitSha: opts.commit || headSha(repoRoot) || 'HEAD',
        summary: opts.reply || '',
        disputed: Boolean(opts.dispute),
        specRef: typeof opts.dispute === 'string' ? opts.dispute : null,
      });
      if (!opts.dryRun && (!opts.prContext || opts.forge)) {
        if (plan.replyBody) {
          forge.replyThread({ pr: prRef, threadId: plan.threadId, body: plan.replyBody });
        }
        if (plan.shouldResolve) {
          forge.resolveThread({ pr: prRef, threadId: plan.threadId });
        } else if (plan.disputed && plan.escalationLabel) {
          forge.addLabel({ pr: prRef, label: plan.escalationLabel });
        }
      }
      if (opts.json) {
        jsonOut({ changeId: slug, pr: prNum, resolutionPlan: plan });
      } else {
        log.ok(plan.shouldResolve
          ? `[PR #${prRef}] Thread ${opts.resolveThread} replied & resolved (${plan.commitMessage}).`
          : `[PR #${prRef}] Thread ${opts.resolveThread} marked DISPUTED — escalated for human arbitration (resolve blocked).`);
      }
      return 0;
    }

    if (breaker.tripped) {
      if (!opts.dryRun && (!opts.prContext || opts.forge)) {
        forge.postComment({ pr: prRef, body: breaker.synthesisReport });
        forge.addLabel({ pr: prRef, label: breaker.label });
      }
      if (opts.json) {
        jsonOut({ changeId: slug, pr: prNum, triage, circuitBreaker: breaker });
      } else {
        log.error(`[PR #${prRef}] Anti-Thrashing Circuit Breaker tripped (Round ${triage.round}/${triage.maxRounds}). Automated edits halted.`);
        log.info(breaker.synthesisReport);
      }
      return breaker.exitCode;
    }

    if (opts.json) {
      jsonOut({ changeId: slug, pr: prNum, triage, circuitBreaker: breaker });
      return 0;
    }

    const advisoryCount = (triage.advisoryFindings || []).length;
    const deferredAdvisoryCount = advisoryScope.deferredAdvisory.length;
    if (!opts.quiet) {
      log.step(formatTriageSummaryLine({
        prRef,
        triage,
        advisoryCount,
        deferredAdvisoryCount,
        includeAdvisory: Boolean(opts.includeAdvisory),
      }));
    }
    printTriageThreads(triage, prRef, {
      verbose: Boolean(opts.verbose),
      showManualHint: !opts.includeAdvisory || Boolean(opts.dryRun),
    });
    if (opts._triageOut && typeof opts._triageOut === 'object') {
      opts._triageOut.prRef = prRef;
      opts._triageOut.branch = branch;
      opts._triageOut.slug = slug;
      opts._triageOut.repoRoot = repoRoot;
      opts._triageOut.forge = forge;
      opts._triageOut.triage = triage;
      opts._triageOut.impactPaths = impactPathsForFix;
      opts._triageOut.deferredAdvisory = advisoryScope.deferredAdvisory;
      opts._triageOut.prHeadBranch = prCtx.headRefName || null;
      opts._triageOut.prHeadOid = prCtx.headRefOid || null;
      opts._triageOut.fixTargets = [
        ...triage.actionableThreads,
        ...triage.suggestionThreads,
        ...(triage.topComments || []).filter((c) => c.classification?.requiresCodeOrSpecEdit === true),
        ...(opts.includeAdvisory ? advisoryScope.inScopeAdvisoryComments : []),
      ];
    }
    if (opts.includeAdvisory && (triage.advisoryFindings || []).length > 0 && !opts.json && !opts.quiet) {
      for (const f of triage.advisoryFindings) {
        if (f.outOfEnvelopePaths?.length > 0) {
          log.warn(`  [DEFERRED:${f.severity}] ${f.outOfEnvelopePaths.join(', ')} (outside Impact; update spec or follow-up PR)`);
          if (opts.verbose) {
            log.info(`    ${formatFindingSnippet(f.body, 140)}`);
          }
        } else if (opts.verbose) {
          log.info(`  [ADVISORY:${f.severity}] ${formatFindingSnippet(f.body, 120)}`);
        }
      }
    }
  }

  if (!opts.fromPr && !opts.v2Dag && !opts.quiet) {
    if (isAutoPr) {
      log.info(`Auto-PR delegation: ENABLED (agent is authorized to open Implementation PR once tasks & verify pass).`);
    } else {
      log.info(`Auto-PR delegation: DISABLED (local-only mode; run \`asdlc pr\` when ready to submit).`);
    }
    log.info(`Ready for implementation. Follow task-level TDD loop in tasks.md.`);
    if (!opts.json) {
      const taskCount = parseTaskItems(readText(tasksPath)).length;
      if (taskCount > 0) {
        log.info(`[TODO SYNC REQUIRED] Run \`asdlc status ${slug} --json\` and mirror its ${taskCount} \`.tasks\` to your host Todo tool (todowrite / TodoWrite / update_plan / update_steps); re-sync if Converge adds tasks.`);
      }
    }
  }
  return 0;
}

/**
 * Ensure `.sdd/changes/<slug>/tasks.yaml` exists at `apply` start.
 * Compiles it deterministically from approved `specs/**` ACs + `proposal.md` `## Impact`
 * when absent; returns `{ ready: false, reason }` for legacy V1 changes without Impact/ACs.
 */
export function ensureTasksYamlForApply(repoRoot, slug, { requireV2 = false } = {}) {
  const existing = resolveTasksYamlPath(repoRoot, slug);
  if (exists(existing)) {
    return { ready: true, generated: false, path: existing, message: null };
  }
  const proposalPath = path.join(changeDir(repoRoot, slug), 'proposal.md');
  const proposalText = exists(proposalPath) ? readText(proposalPath) : '';
  const impact = parseImpactPaths(proposalText);
  if (!impact.found) {
    if (requireV2) {
      fail(`Invalid ## Impact envelope for '${slug}': ${impact.error || 'missing ```yaml paths block'}`, {
        code: 'TASKS_YAML_INVALID',
        hint: 'Add a fenced ```yaml paths: block under ## Impact in proposal.md, or omit --runner-mode for V1.',
      });
    }
    return { ready: false, reason: 'no_impact_paths' };
  }
  if (impact.error) {
    fail(`Invalid ## Impact envelope for '${slug}': ${impact.error}`, {
      code: 'TASKS_YAML_INVALID',
      hint: 'Fix the ## Impact YAML paths block in proposal.md and verify with `asdlc lint`.',
    });
  }
  const dag = generateTasksYamlFromSpecs(repoRoot, slug);
  if (dag.generated) {
    // V2 single source of truth: tasks.yaml owns execution state; tasks.md becomes
    // its read-only projection (avoids a second independently authored micro checklist).
    const parsedDag = parseTasksYaml(readText(dag.path));
    if (parsedDag.ok) {
      writeText(
        path.join(changeDir(repoRoot, slug), 'tasks.md'),
        renderTasksMdProjection(slug, parsedDag.doc, null)
      );
    }
    return {
      ready: true,
      generated: true,
      path: dag.path,
      message: `generated .sdd/changes/${slug}/tasks.yaml (${dag.taskCount} DAG task(s), ${dag.acCount} AC(s))`,
    };
  }
  fail(`Failed to compile tasks.yaml for '${slug}': ${(dag.errors || [dag.reason || 'dag_invalid']).join('; ')}`, {
    code: 'TASKS_YAML_INVALID',
    hint: 'Check proposal.md ## Impact paths and spec ACs with `asdlc lint`.',
  });
}

/**
 * Classify whether `asdlc apply` should route to V1 guard-only or V2 DAG runner.
 * Explicit V2 signals (`--runner-mode`, `ASDLC_RUNNER_MODE`, `.sdlc/policy.yaml` `runner.mode`),
 * an existing `tasks.yaml`, or a fenced `## Impact` yaml block route to `'dag'`.
 */
export function classifyApplyRoute({ proposalText = '', hasTasksYaml = false, explicitV2 = false } = {}) {
  const impact = parseImpactPaths(proposalText);
  const route = (hasTasksYaml || impact.found || explicitV2) ? 'dag' : 'guard';
  return { route, impact };
}

/**
 * Goal-mode Meta-Supervisor step: diagnoses shared/cross-task blockers on the integration branch,
 * stages new and modified files safely, enforces Impact scope + lock guards + trusted tests,
 * and rolls back on any violation or failure.
 */
export async function runGoalSupervisorStep({
  slug,
  repoRoot,
  baseBranch,
  runId,
  integrationBranch,
  integrationWorktreePath,
  hCfg,
  signal = null,
  adapterOverride = null,
  blockedTasks = [],
  round = 1,
  harnessInvoker = invokeHarness,
  testRunner = runTrustedTestInWorktree,
  transientRetries = null,
  transientRetryDelayMs = 1000,
}) {
  const proposalPath = path.join(changeDir(repoRoot, slug), 'proposal.md');
  if (!exists(proposalPath)) return { ok: false, reason: 'supervisor_missing_proposal' };
  const impact = parseImpactPaths(readText(proposalPath));
  if (!impact.found || impact.error || impact.paths.length === 0) {
    return { ok: false, reason: 'supervisor_invalid_impact_envelope' };
  }

  // Never let the supervisor stage pre-existing files from the main checkout (notably --in-place).
  // Its edits happen on a clean task branch based on the current integration branch.
  const supervisorTaskId = `goal-supervisor-r${round}`;
  const wt = createTaskWorktree(repoRoot, slug, runId, supervisorTaskId, { fromRef: integrationBranch });
  const supervisorWorktreePath = wt.worktreePath;
  const supervisorLogPath = path.join(sddRunDir(repoRoot, slug, runId || 'run'), `${supervisorTaskId}.log`);
  const pol = loadPolicy(repoRoot, { baseRef: baseBranch });
  const configuredRetries = Number(pol?.runner?.transient_retries);
  const maxRetries = Number.isInteger(transientRetries) && transientRetries >= 0
    ? transientRetries
    : (Number.isInteger(configuredRetries) && configuredRetries >= 0 ? configuredRetries : 3);
  const summary = blockedTasks.map((t) => `- ${t.id}: ${t.reason || 'blocked'}`).join('\n');
  log.warn(`[${slug}] Goal supervisor (round ${round}): diagnosing ${blockedTasks.length} blocked task(s)...`);

  try {
    await invokeHarnessWithTransientRetry({
      args: {
        harness: hCfg.harness,
        role: 'impl',
        model: hCfg.implModel,
        cwd: supervisorWorktreePath,
        signal,
        adapterOverride,
        logPath: supervisorLogPath,
        prompt: [
          `Goal-mode Meta-Supervisor (round ${round}) for change '${slug}'.`,
          'The following DAG tasks failed and blocked downstream progress:',
          summary,
          '',
          'Inspect shared repo configuration (root/workspace package.json, test scripts, tsconfig, shared exports) and fix any shared infrastructure or cross-task blocker on the integration branch.',
          'Rules: do NOT weaken tests, delete assertions, modify openspec/ files, or edit files outside the declared Impact paths. Commit your fixes before exiting.',
        ].join('\n'),
      },
      maxRetries,
      retryDelayMs: transientRetryDelayMs,
      signal,
      invoker: harnessInvoker,
      onRetry: (attempt, err) => {
        log.warn(`[${slug}] Goal supervisor transient failure (attempt ${attempt}/${maxRetries}): ${err?.message || err}; retrying...`);
      },
    });

    // The isolated worktree starts clean, so smart staging cannot capture unrelated user files.
    stageImplementationChanges(supervisorWorktreePath);
    const staged = (git(['diff', '--cached', '--name-only'], supervisorWorktreePath, { allowFail: true }) || '').trim();
    if (staged) {
      git(['commit', '-m', `fix(${slug}): supervisor resolve shared blocker (round ${round})`], supervisorWorktreePath);
    }

    const postHead = headSha(supervisorWorktreePath);
    if (postHead === wt.baseSha) return { ok: false, reason: 'supervisor_no_changes' };

    const locked = changeLockedPaths(slug);
    const scopeCheck = checkWorktreeScope(supervisorWorktreePath, wt.baseSha, impact.paths);
    const touchedLocked = scopeCheck.changed.filter((f) => locked.some((l) => f === l || f.startsWith(`${l}/`)));
    if (touchedLocked.length > 0) {
      return { ok: false, reason: 'supervisor_locked_path_violation' };
    }
    if (!scopeCheck.ok) {
      log.warn(`[${slug}] Goal supervisor modified out-of-envelope path(s): ${scopeCheck.violations.join(', ')}.`);
      return { ok: false, reason: 'supervisor_scope_violation' };
    }

    const testRun = await testRunner({
      repoRoot,
      worktreePath: supervisorWorktreePath,
      baseRef: baseBranch,
      taskId: supervisorTaskId,
      runId,
      signal,
      requireClean: true,
      ignorePrefixes: [`openspec/changes/${slug}/`, '.sdd/', '.asdlc/'],
    });
    if (!testRun?.report?.passed) {
      log.warn(`[${slug}] Goal supervisor changes failed trusted tests.`);
      return { ok: false, reason: 'supervisor_trusted_test_failed' };
    }

    const merge = mergeTaskNoFf(integrationWorktreePath, wt.branch, supervisorTaskId);
    if (!merge.ok) return { ok: false, reason: merge.conflict ? 'supervisor_merge_conflict' : 'supervisor_merge_failed' };
    return { ok: true, commit: merge.mergeCommit };
  } catch (err) {
    if (err?.code === 'HARNESS_QUOTA_EXCEEDED') throw err;
    log.warn(`[${slug}] Goal supervisor failed: ${err.message}`);
    return { ok: false, reason: 'supervisor_execution_failed' };
  } finally {
    removeTaskWorktree(repoRoot, supervisorWorktreePath, wt.branch);
  }
}

/**
 * Execute the V2 DAG + independent review pipeline for `asdlc apply`.
 * Exported so tests can exercise `apply` -> `completed` -> `runReviewFixLoop` with `adapterOverride`.
 */
export async function runV2ApplyPipeline({
  changeId,
  repoRoot,
  slug,
  tasksYamlPath,
  opts = {},
  adapterOverride = null,
  prCreator = createPR,
} = {}) {
  if (!headSha(repoRoot)) {
    fail('Git repository has no commits on HEAD (cannot create V2 integration branch/worktrees)', {
      code: 'GIT_NO_HEAD',
      hint: 'Run `asdlc init` (or `git init && git add -A && git commit -m "init"`) first.',
    });
  }
  const rawBase = opts.targetBranch ?? opts.protectedBranch;
  const baseBranch = (rawBase && git(['rev-parse', '--verify', rawBase], repoRoot, { allowFail: true }))
    ? rawBase
    : resolveDefaultBranch(repoRoot);
  const hCfg = resolveHarnessConfig({
    cliHarness: opts.harness,
    cliReviewHarness: opts.reviewHarness,
    cliImplModel: opts.model,
    cliReviewModel: opts.reviewModel,
    repoRoot,
    baseRef: baseBranch,
  });

  const probe = await probeHarness(hCfg.harness, { adapterOverride });
  if (!probe.ok) {
    fail(`Harness '${hCfg.harness}' is not available: ${probe.error}`, {
      code: 'HARNESS_UNAVAILABLE',
      hint: `Ensure '${probe.command}' is installed and authenticated, or run \`asdlc doctor\`.`,
    });
  }
  if (hCfg.reviewHarness && hCfg.reviewHarness !== hCfg.harness) {
    const revProbe = await probeHarness(hCfg.reviewHarness, { adapterOverride });
    if (!revProbe.ok) {
      fail(`Review harness '${hCfg.reviewHarness}' is not available: ${revProbe.error}`, {
        code: 'HARNESS_UNAVAILABLE',
        hint: `Ensure '${revProbe.command}' is installed and authenticated, or run \`asdlc doctor\`.`,
      });
    }
  }

  const levelInfo = readEffectiveLevel(repoRoot, slug, { baseRef: baseBranch });
  let confidence = null;
  let mandatoryHumanReview = false;
  try {
    let latest = loadLatestAssessment(repoRoot, slug);
    const proposalPath = path.join(changeDir(repoRoot, slug), 'proposal.md');
    if ((!latest || latest.risk?.confidence === 'low') && exists(proposalPath)) {
      try {
        const refreshed = await assess({
          repoRoot,
          changeId: slug,
          stage: 'spec',
          baseRef: baseBranch,
        });
        if (refreshed?.risk?.confidence) {
          latest = refreshed;
        }
      } catch { /* keep previous assessment if refresh fails */ }
    }
    if (latest) {
      confidence = latest.risk?.confidence || null;
      mandatoryHumanReview = Boolean(latest.governance?.mandatory_human_review);
    }
  } catch { /* ignore */ }
  const runnerMode = resolveRunnerMode({
    cliMode: opts.runnerMode,
    repoRoot,
    baseRef: baseBranch,
    riskLevel: levelInfo?.effectiveLevel || null,
    confidence,
    mandatoryHumanReview,
  });
  const managedMetaFiles = managedChangeMetaPaths(slug);
  const preRunMetaDirty = opts._preRunMetaDirty instanceof Set
    ? opts._preRunMetaDirty
    : listDirtyManagedMetaFiles(repoRoot, slug);
  // Record the effective runner mode so later `asdlc pr` calls can enforce
  // the auto+goal-only auto-merge matrix (auto+guided stays human merge).
  const changeMetaPath = path.join(changeDir(repoRoot, slug), '.openspec.yaml');
  if (exists(changeMetaPath)) {
    try {
      let metaText = readText(changeMetaPath);
      metaText = upsertYamlKey(metaText, 'runnerMode', runnerMode);
      writeText(changeMetaPath, metaText);
    } catch { /* metadata update is advisory */ }
  }
  const pol = loadPolicy(repoRoot, { baseRef: baseBranch });
  const integrationEvery = pol?.runner?.integration_every ?? 1;
  const testSlots = pol?.runner?.test_slots ?? 1;

  const parsedTasksForTui = parseTasksYaml(readText(tasksYamlPath));
  const tasksDocForTui = parsedTasksForTui.ok ? parsedTasksForTui.doc : null;
  let initialStateForTui = null;
  if (tasksDocForTui) {
    try {
      initialStateForTui = deriveState(loadLedger(repoRoot, slug), tasksDocForTui);
    } catch { /* ignore */ }
  }
  const applyVerbosity = opts.quiet ? 'quiet' : (opts.verbose ? 'verbose' : 'normal');
  const tui = createApplyTui({
    slug,
    level: levelInfo?.effectiveLevel || '',
    runnerMode,
    harness: hCfg.harness,
    model: hCfg.implModel,
    reviewHarness: hCfg.reviewHarness,
    reviewModel: hCfg.reviewModel,
    tasksDoc: tasksDocForTui,
    initialState: initialStateForTui,
    verbosity: applyVerbosity,
  });
  if (!opts.json) {
    tui.printBanner();
  }

  const ac = new AbortController();
  let sigCount = 0;
  const onSig = () => {
    sigCount += 1;
    if (sigCount >= 2) {
      process.exit(130);
    }
    if (!opts.json) {
      tui.printInterrupting();
    }
    ac.abort();
  };
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);

  const useInPlace = opts.worktree || (opts.concurrency ?? 1) > 1
    ? false
    : opts.inPlace !== false;
  let res;
  let reviewLoopResult = null;
  try {
    res = await runChangeDag(changeId, {
      repoRoot,
      concurrency: opts.concurrency,
      inPlace: useInPlace,
      baseRef: baseBranch,
      mode: runnerMode,
      guidedCheckpoints: runnerMode === 'guided',
      preReviewCheckpoint: runnerMode === 'guided',
      checkpointEvery: pol?.runner?.checkpoint_every ?? 1,
      onRiskCheck: runnerMode === 'goal' ? createMidRunRiskCheck(repoRoot, slug, baseBranch) : null,
      onGoalSupervisor: runnerMode === 'goal'
        ? async ({ blockedTasks, round, integrationBranch, worktreePath: intWtPath, runId }) => runGoalSupervisorStep({
            slug,
            repoRoot,
            baseBranch,
            runId,
            integrationBranch,
            integrationWorktreePath: intWtPath,
            hCfg,
            signal: ac.signal,
            adapterOverride,
            blockedTasks,
            round,
          })
        : null,
      integrationTestEvery: integrationEvery,
      testSlotCapacity: testSlots,
      defaultTimeoutMs: Number(pol?.runner?.task_timeout_ms) || DEFAULT_TASK_TIMEOUT_MS,
      postTimeoutGraceMs: DEFAULT_EXECUTOR_VERIFICATION_GRACE_MS,
      signal: ac.signal,
      onEvent: (ev) => {
        if (opts.json) return;
        if (ev.type === 'task.started') tui.setPhase(ev.taskId ? `task ${ev.taskId}` : 'tasks');
        else if (ev.type === 'merged') tui.setPhase('integration');
        tui.handleEvent(ev);
      },
      executor: createHarnessExecutor({
        harness: hCfg.harness,
        model: hCfg.implModel,
        repoRoot,
        mode: runnerMode,
        slug,
        // Keep each task in a fresh harness session: reusing one session across the
        // DAG causes context/tool-output accumulation and makes later tasks slower
        // and less deterministic. In-task heal rounds still resume the task session.
        reuseSession: false,
        adapterOverride,
        onProgress: opts.json ? null : (ev) => tui.handleProgress(ev),
      }),
    });

    if (res.status === 'paused') {
      const reason = res.pausedReason || 'checkpoint';
      if (opts.json) {
        jsonOut({ changeId: slug, status: 'paused', pausedReason: reason, runId: res.runId, integrationBranch: res.integrationBranch });
      } else {
        tui.printSummary({
          status: 'paused',
          pausedReason: reason,
          durationMs: res.durationMs,
          state: res.state,
        });
      }
      return { exitCode: 0, res, reviewLoopResult: null };
    }

    if (res.status === 'completed' && !ac.signal.aborted) {
      const repaired = repairChangeState({ repoRoot, slug });
      if (repaired.repaired.length > 0 && !opts.json) {
        log.warn(`[${slug}] deterministic recovery: repaired ${repaired.repaired.join(', ')}`);
      }
      if (res.integrationBranch) {
        syncChangeMetadataBeforeReview({
          repoRoot,
          slug,
          integrationBranch: res.integrationBranch,
        });
      }
      if (!opts.json) {
        tui.setPhase('review');
        tui.printReviewStart(hCfg.reviewHarness, hCfg.reviewModel);
      }
      const parsedTasks = parseTasksYaml(readText(tasksYamlPath));
      try {
        reviewLoopResult = await runReviewFixLoop({
          implHarness: hCfg.harness,
          implModel: hCfg.implModel,
          reviewHarness: hCfg.reviewHarness,
          reviewModel: hCfg.reviewModel,
          repoRoot,
          slug,
          runId: res.runId,
          integrationBranch: res.integrationBranch,
          baseRef: baseBranch,
          tasksDoc: parsedTasks.ok ? parsedTasks.doc : null,
          signal: ac.signal,
          inPlace: useInPlace,
          implAdapterOverride: adapterOverride,
          reviewAdapterOverride: adapterOverride,
          onProgress: opts.json ? null : (ev) => tui.handleReviewProgress(ev),
        });
        res.review = reviewLoopResult.review;
        res.reviewFixRounds = reviewLoopResult.rounds;
        if (reviewLoopResult.ok && res.integrationBranch) {
          try {
            appendEvent(repoRoot, slug, {
              runId: res.runId,
              type: 'phase.recorded',
              payload: { phase: 'reviewed' },
            });
          } catch (checkpointErr) {
            if (!opts.json && !opts.quiet) log.warn(`[${slug}] phase checkpoint 'reviewed' not recorded: ${checkpointErr.message}`);
          }
        }
      } catch (err) {
        if (!pauseOnHarnessQuota({ err, repoRoot, slug, runId: res.runId, opts, res })) throw err;
        reviewLoopResult = { ok: false, rounds: 0, reason: res.pausedReason, review: null };
        res.reviewError = err?.message || res.pausedReason;
        res.state = deriveState(loadLedger(repoRoot, slug), parsedTasks.ok ? parsedTasks.doc : null);
      }
    }
  } finally {
    process.removeListener('SIGINT', onSig);
    process.removeListener('SIGTERM', onSig);
  }

  if (opts.json) {
    jsonOut(res);
  } else {
    tui.printSummary({
      status: res.status,
      pausedReason: res.pausedReason || null,
      durationMs: res.durationMs,
      state: res.state,
    });
    if (reviewLoopResult && !opts.quiet) {
      const reasonSuffix = reviewLoopResult.reason ? `, reason: ${reviewLoopResult.reason}` : '';
      log.info(`  review: ${reviewLoopResult.review?.verdict || 'not-run'} (fixRounds=${reviewLoopResult.rounds}${reasonSuffix})`);
    }
    if (res.status === 'completed' && !opts.quiet) {
      const topo = resolveTopology({ repoRoot, slug, baseRef: baseBranch, cliMode: opts.mode });
      if (topo.isSinglePr) {
        const drift = computePlanDrift(repoRoot, slug);
        if (drift.tracked) {
          if (drift.drifted) {
            log.warn(renderPlanDriftSummary(drift));
          } else {
            log.info('Track B advisory: tasks.yaml matches the plan snapshot (no drift).');
          }
        }
      }
    }
  }
  const reviewOk = !reviewLoopResult || reviewLoopResult.ok;
  let prResult = null;
  if (res.status === 'completed' && reviewOk) {
    const metaPath = path.join(changeDir(repoRoot, slug), '.openspec.yaml');
    const metaText = exists(metaPath) ? readText(metaPath) : '';
    const shouldAutoPr = opts.autoPr !== false && (
      opts.autoPr === true
      || /^\s*autoPr:\s*['"]?true['"]?\s*$/m.test(metaText)
      || (runnerMode === 'goal' && !process.env.NODE_TEST_CONTEXT)
    );
    if (shouldAutoPr && res.integrationBranch) {
      try {
        appendEvent(repoRoot, slug, {
          runId: res.runId,
          type: 'phase.recorded',
          payload: { phase: 'pr_pending', integrationBranch: res.integrationBranch },
        });
      } catch (checkpointErr) {
        if (!opts.json && !opts.quiet) log.warn(`[${slug}] phase checkpoint 'pr_pending' not recorded: ${checkpointErr.message}`);
      }
      if (!opts.json) tui.setPhase('auto-PR');
      const prWorkspace = prepareAutoPrWorkspace({
        repoRoot,
        slug,
        integrationBranch: res.integrationBranch,
        inPlace: useInPlace,
      });
      const prRoot = prWorkspace.repoRoot;
      try {
      const cleanTarget = String(baseBranch || 'main').replace(/^origin\//, '');
      const prOpts = {
        mode: opts.mode,
        org: opts.org,
        repoRoot: prRoot,
        runnerMode,
        verbose: Boolean(opts.verbose),
        quiet: Boolean(opts.quiet),
      };
      const isVerifyFailure = (err) => String(err?.message || '').includes('implementation verification failed');
      const maxVerifyHealRounds = 2;
      if (!opts.json) tui.setPhase('verify + PR');
      const attemptPr = () => prCreator(slug, cleanTarget, prOpts);
      try {
        prResult = await attemptPr();
      } catch (err) {
        if (runnerMode !== 'goal' || !isVerifyFailure(err)) {
          throw err;
        }
        log.warn(`[${slug}] auto-PR verify gate failed in goal mode; retrying once...`);
        try {
          prResult = await attemptPr();
        } catch (retryErr) {
          if (!isVerifyFailure(retryErr) || ac.signal.aborted) {
            throw retryErr;
          }
          let lastVerifyErr = retryErr;
          for (let healRound = 1; healRound <= maxVerifyHealRounds; healRound += 1) {
            log.warn(`[${slug}] verify gate still failing; invoking ${hCfg.harness} to self-heal in goal mode (round ${healRound}/${maxVerifyHealRounds})...`);
            const preFixHead = headSha(prRoot);
            try {
              await invokeHarness({
                harness: hCfg.harness,
                role: 'impl',
                model: hCfg.implModel,
                cwd: prRoot,
                signal: ac.signal,
                adapterOverride,
                prompt: [
                  `Goal-mode auto-PR pre-flight verification failed for change '${slug}' (self-heal round ${healRound}/${maxVerifyHealRounds}).`,
                  `Run \`asdlc verify ${slug}\` (and \`asdlc test ${slug}\` if acceptance-tests failed) to inspect the exact failure.`,
                  'Fix the root cause in the implementation without weakening tests, deleting assertions, or modifying locked files under openspec/.',
                  'Commit your fixes before finishing.',
                ].join('\n'),
              });
            } catch (healErr) {
              if (pauseOnHarnessQuota({ err: healErr, repoRoot: prRoot, slug, runId: res.runId, opts, res })) {
                res.reviewError = healErr?.message || res.pausedReason;
                prResult = null;
                break;
              }
              throw healErr;
            }
            const statusOut = (git(['status', '--porcelain'], prRoot, { allowFail: true }) || '').trim();
            if (statusOut) {
              stageImplementationChanges(prRoot);
              git(['commit', '-m', `fix(${slug}): resolve goal-mode verify gate failure (round ${healRound})`], prRoot, { allowFail: true });
            }
            if (headSha(prRoot) !== preFixHead) {
              const parsedTasks = parseTasksYaml(readText(tasksYamlPath));
              try {
                reviewLoopResult = await runReviewFixLoop({
                  implHarness: hCfg.harness,
                  implModel: hCfg.implModel,
                  reviewHarness: hCfg.reviewHarness,
                  reviewModel: hCfg.reviewModel,
                  repoRoot: prRoot,
                  slug,
                  runId: res.runId,
                  integrationBranch: res.integrationBranch,
                  baseRef: baseBranch,
                  tasksDoc: parsedTasks.ok ? parsedTasks.doc : null,
                  signal: ac.signal,
                  inPlace: true,
                  implAdapterOverride: adapterOverride,
                  reviewAdapterOverride: adapterOverride,
                  onProgress: opts.json ? null : (ev) => tui.handleReviewProgress(ev),
                });
                res.review = reviewLoopResult.review;
                res.reviewFixRounds = (res.reviewFixRounds || 0) + reviewLoopResult.rounds;
              } catch (reviewErr) {
                if (pauseOnHarnessQuota({ err: reviewErr, repoRoot: prRoot, slug, runId: res.runId, opts, res })) {
                  res.reviewError = reviewErr?.message || res.pausedReason;
                  prResult = null;
                  break;
                }
                throw reviewErr;
              }
              if (!reviewLoopResult?.ok) {
                lastVerifyErr = new Error(`Goal-mode verify self-heal round ${healRound} review failed: ${reviewLoopResult?.reason || 'not converged'}`);
                break;
              }
            }
            try {
              prResult = await attemptPr();
              lastVerifyErr = null;
              break;
            } catch (verifyErr) {
              if (!isVerifyFailure(verifyErr) || ac.signal.aborted) {
                throw verifyErr;
              }
              lastVerifyErr = verifyErr;
            }
          }
          if (!prResult && res.status !== 'paused') {
            throw lastVerifyErr;
          }
        }
      }
      } catch (autoPrErr) {
        if (autoPrErr && typeof autoPrErr === 'object') {
          autoPrErr.phase = 'auto-PR';
          if (!autoPrErr.code) autoPrErr.code = 'AUTO_PR_FAILED';
          if (!autoPrErr.hint) {
            autoPrErr.hint = `Completed tasks/review are preserved. Re-run \`asdlc go ${slug}\` to retry auto-PR.`;
          }
        }
        throw autoPrErr;
      } finally {
        prWorkspace.cleanup();
      }
      res.pr = prResult;
      if (prResult) {
        try {
          appendEvent(repoRoot, slug, {
            runId: res.runId,
            type: 'phase.recorded',
            payload: {
              phase: 'pr_created',
              prNumber: prResult.number ?? null,
              prUrl: prResult.url ?? null,
            },
          });
        } catch (checkpointErr) {
          if (!opts.json && !opts.quiet) log.warn(`[${slug}] phase checkpoint 'pr_created' not recorded: ${checkpointErr.message}`);
        }
        // When auto-PR ran in a separate integration worktree, the main checkout
        // still carries copies of .openspec.yaml / tasks.md generated before
        // branching. Clean only files that were clean prior to this run so we
        // never overwrite unrelated local user edits.
        if (!useInPlace) {
          for (const rel of managedMetaFiles) {
            if (preRunMetaDirty.has(rel)) continue;
            const existsAtHead = git(['cat-file', '-e', `HEAD:${rel}`], repoRoot, { allowFail: true }) !== null;
            if (existsAtHead) {
              git(['checkout', 'HEAD', '--', rel], repoRoot, { allowFail: true });
            } else if (res.integrationBranch && git(['cat-file', '-e', `${res.integrationBranch}:${rel}`], repoRoot, { allowFail: true }) !== null) {
              git(['rm', '-f', '--ignore-unmatch', '--', rel], repoRoot, { allowFail: true });
              try { fs.rmSync(path.join(repoRoot, rel), { force: true }); } catch { /* ignore */ }
            }
          }
        }
      }
    } else if (!opts.json && !opts.quiet) {
      log.info(`  Next: run \`asdlc verify ${slug}\` and \`asdlc pr ${slug}\` (or pass \`--auto-pr\`).`);
    }
  }
  return { exitCode: res.status === 'completed' && reviewOk ? 0 : 1, res, reviewLoopResult, prResult };
}

export async function executeApply(changeId, opts = {}) {
  const maybeRoot = resolveRepoRoot(opts);
  const slug = toChangeSlug(changeId);
  const hasProject = exists(openspecDir(maybeRoot));
  const hasChange = hasProject && exists(changeDir(maybeRoot, slug));
  const proposalPath = hasChange ? path.join(changeDir(maybeRoot, slug), 'proposal.md') : null;
  const proposalText = proposalPath && exists(proposalPath) ? readText(proposalPath) : '';
  const hasTasksYaml = hasChange && exists(resolveTasksYamlPath(maybeRoot, slug));
  let repoRunnerMode = null;
  if (hasProject) {
    try {
      repoRunnerMode = loadPolicy(maybeRoot)?.runner?.mode ?? null;
    } catch { /* ignore */ }
  }
  const explicitV2 = Boolean(opts.runnerMode || process.env.ASDLC_RUNNER_MODE || repoRunnerMode);
  const routing = classifyApplyRoute({ proposalText, hasTasksYaml, explicitV2 });

  if (!hasProject || !hasChange || routing.route === 'guard' || opts.guardOnly || opts.fromPr || opts.resolveThread) {
    if (!opts.fromPr && !opts.resolveThread) {
      requireAgentRuntime('apply', opts);
    }
    if (hasChange && routing.route === 'guard' && routing.impact?.sectionFound && !opts.json && !opts.guardOnly && !opts.fromPr && !opts.resolveThread) {
      log.warn(`[${slug}] ## Impact has no fenced \`\`\`yaml paths: block — falling back to V1 guard-only (pass --runner-mode to enforce V2 DAG).`);
    }
    const triageOut = {};
    const guardExit = applyGuard(changeId, opts.fromPr ? { ...opts, _triageOut: triageOut } : opts);
    const isIdeAgentEnv = Boolean(
      opts.guardOnly
      || opts.agent
      || process.env.ASDLC_AGENT === '1'
      || process.env.ASDLC_AGENT === 'true'
      || process.env.CLAUDECODE === '1'
      || process.env.CLAUDE_CODE_ENTRYPOINT
      || process.env.CURSOR_AGENT === '1'
    );
    const noFixRequested = opts.noFix === true || opts.fix === false;
    if (
      guardExit !== 0
      || !opts.fromPr
      || opts.resolveThread
      || opts.dryRun
      || opts.json
      || noFixRequested
      || (isIdeAgentEnv && opts.fix !== true)
      || (process.env.NODE_TEST_CONTEXT && opts.fix !== true)
    ) {
      return guardExit;
    }
    let {
      prRef,
      branch,
      slug: prSlug,
      repoRoot: prRepoRoot,
      forge,
      triage,
      impactPaths = null,
      deferredAdvisory = [],
      fixTargets = [],
      prHeadBranch = null,
      prHeadOid = null,
    } = triageOut;
    if (!prRef || !prRepoRoot) return guardExit;
    const requestedRunnerMode = resolveRunnerMode({ cliMode: opts.runnerMode, repoRoot: prRepoRoot, baseRef: branch });
    if (requestedRunnerMode !== 'goal' && opts.fix !== true) {
      return guardExit;
    }
    let startBranch = (git(['rev-parse', '--abbrev-ref', 'HEAD'], prRepoRoot, { allowFail: true }) || '').trim();
    let startHead = headSha(prRepoRoot);
    let prFixWt = null;
    if (prHeadBranch && startBranch !== prHeadBranch) {
      if (requestedRunnerMode !== 'goal') {
        fail(`[PR #${prRef}] Cannot auto-fix review comments from branch '${startBranch || 'detached'}': PR head branch is '${prHeadBranch}'`, {
          code: 'PR_FIX_WRONG_BRANCH',
          hint: `Run \`git checkout ${prHeadBranch}\` (or use a worktree checked out at the PR head) and re-run \`asdlc fix ${prRef}\`.`,
        });
      }
      log.step(`[PR #${prRef}] Switching to isolated worktree on '${prHeadBranch}' (current branch '${startBranch || 'detached'}' left untouched)...`);
      prFixWt = preparePrFixWorktree({
        repoRoot: prRepoRoot,
        slug: prSlug,
        prRef,
        prHeadBranch,
        prHeadOid,
      });
      prRepoRoot = prFixWt.repoRoot;
      startBranch = (git(['rev-parse', '--abbrev-ref', 'HEAD'], prRepoRoot, { allowFail: true }) || '').trim();
      startHead = headSha(prRepoRoot);
    }
    // Wrap remaining work in finally so any auto-created PR-fix worktree is cleaned up.
    try {
    if (prHeadOid) {
      const headMatches = git(['merge-base', '--is-ancestor', prHeadOid, 'HEAD'], prRepoRoot, { allowFail: true });
      if (headMatches === null) {
        fail(`[PR #${prRef}] Local HEAD ${String(startHead).slice(0, 8)} does not include remote PR head ${String(prHeadOid).slice(0, 8)}`, {
          code: 'PR_FIX_HEAD_MISMATCH',
          hint: `Checkout the PR head branch '${prHeadBranch || '<pr-head>'}' and sync it with origin before running \`asdlc fix ${prRef}\`.`,
        });
      }
      if (startHead !== prHeadOid) {
        fail(`[PR #${prRef}] Local branch is ahead of remote PR head ${String(prHeadOid).slice(0, 8)} (local HEAD ${String(startHead).slice(0, 8)}); unpushed local commits would contaminate the fix.`, {
          code: 'PR_FIX_LOCAL_AHEAD',
          hint: `Push or reset the local commits, then re-run \`asdlc fix ${prRef}\` from the PR head branch.`,
        });
      }
    }
    if (fixTargets.length === 0) {
      if (deferredAdvisory.length > 0) {
        log.warn(`[PR #${prRef}] No in-envelope actionable review comments to fix; ${deferredAdvisory.length} deferred finding(s) require a spec/Impact update or follow-up PR.`);
        for (const f of deferredAdvisory) {
          const where = f.outOfEnvelopePaths?.length ? f.outOfEnvelopePaths.join(', ') : 'outside Impact';
          log.warn(`  [DEFERRED:${f.severity}] ${where}`);
          if (opts.verbose) log.info(`    ${formatFindingSnippet(f.body, 140)}`);
        }
        return 0;
      }
      log.ok(`[PR #${prRef}] No actionable review comments to fix.`);
      return 0;
    }
    const dirtyBefore = (git(['status', '--porcelain', '-uall'], prRepoRoot, { allowFail: true }) || '').trim();
    if (dirtyBefore) {
      fail(`[PR #${prRef}] Cannot auto-fix review comments: working tree has uncommitted changes:\n${dirtyBefore}`, {
        code: 'PR_FIX_DIRTY_WORKTREE',
        hint: `Commit or stash local changes before running \`asdlc fix ${prRef}\`.`,
      });
    }
    const hCfg = resolveHarnessConfig({
      repoRoot: prRepoRoot,
      cliHarness: opts.harness,
      cliReviewHarness: opts.reviewHarness,
      cliModel: opts.model,
      cliReviewModel: opts.reviewModel,
    });
    const cleanTarget = String(branch || 'main').replace(/^origin\//, '');
    const threadPrompt = fixTargets.map((t, i) => {
      const loc = t.path ? `${t.path}${t.line ? `:${t.line}` : ''}` : 'general';
      return `${i + 1}. [id: ${t.id}] (${loc})\n   ${String(t.body || '').trim()}`;
    }).join('\n\n');

    const fixItemCount = fixTargets.reduce((sum, t) => sum + (Array.isArray(t.findings) && t.findings.length > 0 ? t.findings.length : 1), 0);
    log.step(`[PR #${prRef}] Fixing ${fixItemCount} item(s) via ${hCfg.harness} (${hCfg.implModel || 'default'})...`);
    const preFixHead = startHead;
    const preFixBranch = startBranch;
    const sddSnapshot = snapshotChangeSddState(prRepoRoot, prSlug);
    let fixOk = false;
    let fixCommitted = false;
    try {
    await invokeHarness({
      harness: hCfg.harness,
      role: 'impl',
      model: hCfg.implModel,
      cwd: prRepoRoot,
      prompt: [
        `Fix the following PR #${prRef} review comments for change '${prSlug}':`,
        '',
        threadPrompt,
        '',
        'Rules:',
        '- Only modify implementation/test files required to address these comments; do not weaken tests.',
        ...(Array.isArray(impactPaths) && impactPaths.length > 0 ? [
          `- Allowed Scope (Impact envelope; strictly enforced): ${impactPaths.join(', ')}`,
          '- Do NOT modify any file outside Allowed Scope (for example CI workflows or build configs). If a finding requires an out-of-envelope change, skip it and report it in your final response; it will be deferred for a spec/Impact update.',
        ] : []),
        '- Do NOT modify ANY file under openspec/ or .sdd/ (specs, proposal, tasks.md, .openspec.yaml, risk files, tasks.yaml, ledger).',
        '- If a comment truly requires a spec change, do not edit the spec; report it in your final response.',
        '- Run relevant tests to verify your changes.',
        '- Do NOT create git commits; leave changes uncommitted in the working tree so the tool enforces scope, commits with the required refs, and verifies.',
      ].join('\n'),
    });

    const postBranch = (git(['rev-parse', '--abbrev-ref', 'HEAD'], prRepoRoot, { allowFail: true }) || '').trim();
    if (postBranch !== preFixBranch) {
      fail(`[PR #${prRef}] Branch changed during PR auto-fix: started on '${preFixBranch || 'detached'}', now on '${postBranch || 'detached'}'. Aborting before touching openspec/.`, {
        code: 'PR_FIX_BRANCH_CHANGED',
        hint: 'Do not switch branches while `asdlc go --from-pr` is running; inspect the working tree and re-run from the PR head branch.',
      });
    }
    const postHead = headSha(prRepoRoot);
    if (preFixHead && postHead) {
      const stillDescendant = git(['merge-base', '--is-ancestor', preFixHead, 'HEAD'], prRepoRoot, { allowFail: true });
      if (stillDescendant === null) {
        fail(`[PR #${prRef}] HEAD diverged from pre-fix commit ${String(preFixHead).slice(0, 8)} during auto-fix. Aborting before restore.`, {
          code: 'PR_FIX_HEAD_DIVERGED',
          hint: 'Inspect the branch/history, then re-run from the PR head branch.',
        });
      }
    }

    restoreChangeSddState(prRepoRoot, prSlug, sddSnapshot);
    const protectedRestore = restoreProtectedPrFixPaths({ repoRoot: prRepoRoot, preFixHead });
    if (protectedRestore.restored.length > 0) {
      log.warn(`[PR #${prRef}] Reverted out-of-scope edits under openspec/: ${protectedRestore.restored.slice(0, 6).join(', ')}${protectedRestore.restored.length > 6 ? ' …' : ''}`);
    }
    const revertedOutOfEnvelope = revertOutOfScopeFixPaths({ repoRoot: prRepoRoot, preFixHead, impactPaths });
    if (revertedOutOfEnvelope.length > 0) {
      log.warn(`[PR #${prRef}] Reverted out-of-Impact-envelope edits: ${revertedOutOfEnvelope.slice(0, 6).join(', ')}${revertedOutOfEnvelope.length > 6 ? ' …' : ''}`);
    }

    const dirty = (git(['status', '--porcelain'], prRepoRoot, { allowFail: true }) || '').trim();
    if (dirty) {
      stageImplementationChanges(prRepoRoot);
      const refs = fixTargets.map((t) => `(ref: #${t.id})`).join(' ');
      git(['commit', '-m', `fix(${prSlug}): address PR #${prRef} review comments ${refs}`], prRepoRoot, { allowFail: true });
    }

    const netChangedAfterFix = (git(['diff', '--name-only', `${preFixHead}..HEAD`], prRepoRoot, { allowFail: true }) || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (headSha(prRepoRoot) === preFixHead || netChangedAfterFix.length === 0) {
      if (headSha(prRepoRoot) !== preFixHead) {
        git(['reset', '--hard', preFixHead], prRepoRoot, { allowFail: true });
      }
      log.warn(`[PR #${prRef}] Harness produced no in-envelope changes; skipping push and thread resolution.`);
      return 1;
    }

    const prTasksYamlPath = resolveTasksYamlPath(prRepoRoot, prSlug);
    const parsedPrTasks = exists(prTasksYamlPath) ? parseTasksYaml(readText(prTasksYamlPath)) : { ok: false };
    const prFixRunId = `pr-fix-${Date.now()}`;
    fixCommitted = true;
    log.step(`[PR #${prRef}] Running independent review via ${hCfg.reviewHarness} (${hCfg.reviewModel || 'default'})...`);
    const currentFixRef = (git(['rev-parse', '--abbrev-ref', 'HEAD'], prRepoRoot, { allowFail: true }) || '').trim();
    const reviewLoop = await runReviewFixLoop({
      implHarness: hCfg.harness,
      implModel: hCfg.implModel,
      reviewHarness: hCfg.reviewHarness,
      reviewModel: hCfg.reviewModel,
      repoRoot: prRepoRoot,
      slug: prSlug,
      runId: prFixRunId,
      integrationBranch: (!currentFixRef || currentFixRef === 'HEAD') ? headSha(prRepoRoot) : currentFixRef,
      baseRef: branch,
      tasksDoc: parsedPrTasks.ok ? parsedPrTasks.doc : null,
      inPlace: true,
      onProgress: (opts.json || opts.quiet) ? null : (ev) => {
        if (ev?.type === 'review_done') {
          log.info(`  [PR #${prRef}] Review verdict: ${ev.verdict}${ev.afterFixRound ? ` (after fix ${ev.afterFixRound})` : ''}`);
        } else if (ev?.type === 'review_fix_start') {
          log.step(`[PR #${prRef}] [review-fix ${ev.round}/${ev.maxRounds}] ${ev.harness}${ev.model ? ` (${ev.model})` : ''}...`);
        } else if (ev?.type === 'review_fix_done') {
          if (ev.ok) log.ok(`  [PR #${prRef}] [review-fix ${ev.round}/${ev.maxRounds}] merged`);
          else log.warn(`  [PR #${prRef}] [review-fix ${ev.round}/${ev.maxRounds}] failed: ${ev.reason || 'unknown'}`);
        }
      },
    });
    if (reviewLoop.review?.verdict !== 'APPROVE') {
      const reasonSuffix = reviewLoop.reason ? ` — ${reviewLoop.reason}` : '';
      const dirtySuffix = Array.isArray(reviewLoop.dirtyPaths) && reviewLoop.dirtyPaths.length > 0
        ? ` (dirty: ${reviewLoop.dirtyPaths.slice(0, 5).join(', ')})`
        : '';
      fail(`[PR #${prRef}] Independent review did not approve fixes (${reviewLoop.review?.verdict || 'unknown'})${reasonSuffix}${dirtySuffix}`, {
        code: 'PR_FIX_REVIEW_REJECTED',
        hint: `Inspect logs under .sdd/changes/${prSlug}/runs/${prFixRunId}/ for details.`,
      });
    }

    // Re-enforce Impact envelope after independent review-fix loop in case its
    // repair turn touched an out-of-envelope file.
    const postReviewReverted = revertOutOfScopeFixPaths({ repoRoot: prRepoRoot, preFixHead, impactPaths });
    if (postReviewReverted.length > 0) {
      log.warn(`[PR #${prRef}] Reverted out-of-Impact-envelope edits from review-fix loop: ${postReviewReverted.slice(0, 6).join(', ')}${postReviewReverted.length > 6 ? ' …' : ''}`);
      const postReviewDirty = (git(['status', '--porcelain'], prRepoRoot, { allowFail: true }) || '').trim();
      if (postReviewDirty) {
        stageImplementationChanges(prRepoRoot);
        git(['commit', '-m', `fix(${prSlug}): revert out-of-envelope edits from PR #${prRef} review-fix loop`], prRepoRoot, { allowFail: true });
      }
    }

    // Refresh single-session.json after an APPROVED pr-fix review so verify's
    // evidence-binding check reflects the newly reviewed commit instead of the
    // pre-fix SHA. Only updates an already-existing single-session record.
    const prFixSsPath = path.join(sddChangeDir(prRepoRoot, prSlug), 'single-session.json');
    if (exists(prFixSsPath)) {
      try {
        const prevSs = JSON.parse(readText(prFixSsPath));
        const reviewedHead = headSha(prRepoRoot);
        if (prevSs && typeof prevSs === 'object' && reviewedHead) {
          const refreshed = {
            ...prevSs,
            headSha: reviewedHead,
            runId: prFixRunId,
            review: {
              verdict: 'APPROVE',
              headSha: reviewedHead,
              harness: reviewLoop.review?.harness || hCfg.reviewHarness,
              model: reviewLoop.review?.model || hCfg.reviewModel || null,
            },
            updatedBy: 'pr-fix',
            finishedAt: new Date().toISOString(),
          };
          writeText(prFixSsPath, `${JSON.stringify(refreshed, null, 2)}\n`);
        }
      } catch { /* non-fatal; verify will report exact evidence state */ }
    }

    log.step(`[PR #${prRef}] Running verification gates...`);
    // openingPr: true keeps pre-push verify read-only (no risk metadata / tree writes).
    const verifyResults = [];
    let verifyExit = runVerify(prSlug, {
      repoRoot: prRepoRoot,
      base: branch,
      protectedBranch: branch,
      openingPr: true,
      json: true,
      quiet: true,
      outResults: verifyResults,
    });
    if (verifyExit !== 0 && requestedRunnerMode === 'goal') {
      const { repairable, nonRepairable } = selectAutoRepairableVerifyFailures(verifyResults);
      if (repairable.length > 0 && nonRepairable.length === 0) {
        const shaBeforeRepair = headSha(prRepoRoot);
        log.warn(`[PR #${prRef}] Verify failed (${repairable.map((r) => r.name).join(', ')}); invoking goal-mode auto-repair once...`);
        await invokeHarness({
          harness: hCfg.harness,
          role: 'impl',
          model: hCfg.implModel,
          cwd: prRepoRoot,
          prompt: buildVerifyRepairPrompt({ prRef, prSlug, failedChecks: repairable, impactPaths }),
        });
        restoreChangeSddState(prRepoRoot, prSlug, sddSnapshot);
        restoreProtectedPrFixPaths({ repoRoot: prRepoRoot, preFixHead });
        const repairReverted = revertOutOfScopeFixPaths({ repoRoot: prRepoRoot, preFixHead, impactPaths });
        if (repairReverted.length > 0) {
          log.warn(`[PR #${prRef}] Reverted out-of-Impact-envelope edits from verify-repair: ${repairReverted.slice(0, 6).join(', ')}${repairReverted.length > 6 ? ' …' : ''}`);
        }
        const repairDirty = (git(['status', '--porcelain'], prRepoRoot, { allowFail: true }) || '').trim();
        if (repairDirty) {
          stageImplementationChanges(prRepoRoot);
          const refs = fixTargets.map((t) => `(ref: #${t.id})`).join(' ');
          git(['commit', '-m', `fix(${prSlug}): repair verify failure on PR #${prRef} ${refs}`], prRepoRoot, { allowFail: true });
        }
        if (headSha(prRepoRoot) !== shaBeforeRepair) {
          log.step(`[PR #${prRef}] Re-running independent review after verify-repair via ${hCfg.reviewHarness} (${hCfg.reviewModel || 'default'})...`);
          const currentRepairRef = (git(['rev-parse', '--abbrev-ref', 'HEAD'], prRepoRoot, { allowFail: true }) || '').trim();
          const repairReview = await runReviewFixLoop({
            implHarness: hCfg.harness,
            implModel: hCfg.implModel,
            reviewHarness: hCfg.reviewHarness,
            reviewModel: hCfg.reviewModel,
            repoRoot: prRepoRoot,
            slug: prSlug,
            runId: `pr-verify-repair-${Date.now()}`,
            integrationBranch: (!currentRepairRef || currentRepairRef === 'HEAD') ? headSha(prRepoRoot) : currentRepairRef,
            baseRef: branch,
            tasksDoc: parsedPrTasks.ok ? parsedPrTasks.doc : null,
            inPlace: true,
          });
          if (repairReview.review?.verdict !== 'APPROVE') {
            fail(`[PR #${prRef}] Independent review did not approve verify-repair (${repairReview.review?.verdict || 'unknown'})`);
          }
          verifyResults.length = 0;
          verifyExit = runVerify(prSlug, {
            repoRoot: prRepoRoot,
            base: branch,
            protectedBranch: branch,
            openingPr: true,
            json: true,
            quiet: true,
            outResults: verifyResults,
          });
        } else {
          log.warn(`[PR #${prRef}] Verify-repair produced no in-envelope changes; skipping redundant re-verify.`);
        }
      }
    }
    if (verifyExit !== 0) {
      if (verifyResults.length > 0) {
        printGateReport({ title: 'verify', results: verifyResults, verbose: Boolean(opts.verbose) });
      }
      fail(`[PR #${prRef}] Verification gates failed after fixing PR comments (run \`asdlc verify ${prSlug}\`)`);
    }

    log.step(`[PR #${prRef}] Pushing updated commits to origin...`);
    const pushRef = prFixWt && prHeadBranch ? `HEAD:refs/heads/${prHeadBranch}` : 'HEAD';
    const pushArgs = ['-c', 'http.postBuffer=524288000', 'push', 'origin', pushRef];
    let push = gitPush(pushArgs, prRepoRoot);
    if (!push.ok) {
      log.warn(`[PR #${prRef}] git push failed (${push.detail}); retrying once...`);
      push = gitPush(pushArgs, prRepoRoot);
    }
    if (!push.ok) {
      fail(`[PR #${prRef}] git push failed: ${push.detail}`);
    }
    if (opts.verbose && !opts.quiet && !opts.json && push.output) {
      for (const line of push.output.split(/\r?\n|\r/).map((l) => l.trim()).filter(Boolean)) {
        log.info(`  ${line}`);
      }
    }

    const finalSha = headSha(prRepoRoot);
    let resolvedCount = 0;
    const addressedIssueComments = [];
    for (const t of fixTargets) {
      if (t.isIssueComment) {
        addressedIssueComments.push(t.id);
        continue;
      }
      try {
        const plan = buildThreadResolutionPlan(t, {
          commitSha: finalSha,
          summary: `Addressed in ${finalSha.slice(0, 8)} via goal-mode PR fix loop.`,
        });
        if (plan.replyBody) {
          forge.replyThread({ pr: prRef, threadId: plan.threadId, body: plan.replyBody });
        }
        if (plan.shouldResolve) {
          forge.resolveThread({ pr: prRef, threadId: plan.threadId });
          resolvedCount += 1;
        }
      } catch (err) {
        log.warn(`[PR #${prRef}] Could not resolve thread ${t.id}: ${err.message}`);
      }
    }
    if (addressedIssueComments.length > 0) {
      try {
        const refs = addressedIssueComments.map((id) => `\`${id}\``).join(', ');
        const deferredNote = deferredAdvisory.length > 0
          ? `\n\nDeferred out-of-envelope finding(s) (require spec/Impact update or follow-up PR):\n${deferredAdvisory.map((f) => `- [${f.severity}] ${formatFindingSnippet(f.body, 140)}${f.outOfEnvelopePaths?.length ? ` (touches: ${f.outOfEnvelopePaths.join(', ')})` : ''}`).join('\n')}`
          : '';
        forge.postComment({
          pr: prRef,
          body: `<!-- asdlc:event:fix-applied sha=${finalSha.slice(0, 8)} -->\nAddressed PR review findings (${refs}) in \`${finalSha.slice(0, 8)}\` via goal-mode auto-fix loop (verified & pushed).${deferredNote}`,
        });
      } catch (err) {
        log.warn(`[PR #${prRef}] Could not post summary comment: ${err.message}`);
      }
    }

    log.ok(`[PR #${prRef}] Goal-mode fix complete (${finalSha.slice(0, 8)}): resolved ${resolvedCount}/${fixTargets.length} thread(s) and pushed update.`);
    if (deferredAdvisory.length > 0) {
      log.warn(`[PR #${prRef}] Deferred ${deferredAdvisory.length} out-of-envelope finding(s) requiring a spec/Impact update or follow-up PR.`);
    }
    if (triage.questionThreads.length > 0) {
      log.warn(`[PR #${prRef}] ${triage.questionThreads.length} question thread(s) remain open for human response.`);
    }
    fixOk = true;
    return 0;
    } catch (prFixErr) {
      if (!fixOk) {
        const currentHead = headSha(prRepoRoot);
        const dirtyNow = (git(['status', '--porcelain', '-uall'], prRepoRoot, { allowFail: true }) || '').trim();
        if (fixCommitted && currentHead && currentHead !== preFixHead && !dirtyNow) {
          log.warn(`[PR #${prRef}] Preserved committed fix at ${String(currentHead).slice(0, 8)} (failure occurred after fix was committed, during review/verification).`);
        } else if (currentHead && currentHead !== preFixHead) {
          const canRollback = git(['merge-base', '--is-ancestor', preFixHead, 'HEAD'], prRepoRoot, { allowFail: true }) !== null;
          if (canRollback) {
            git(['reset', '--hard', preFixHead], prRepoRoot, { allowFail: true });
            log.warn(`[PR #${prRef}] Rolled back failed fix attempt to ${String(preFixHead).slice(0, 8)} so retries are not poisoned by unpushed commits.`);
          }
        } else if (dirtyNow) {
          git(['reset', '--hard', preFixHead], prRepoRoot, { allowFail: true });
          log.warn(`[PR #${prRef}] Reverted failed fix attempt working-tree changes to ${String(preFixHead).slice(0, 8)}.`);
        }
      }
      throw prFixErr;
    }
    } finally {
      prFixWt?.cleanup();
    }
  }

  const repoRoot = requireRepo(opts);
  const isAgentInvocation = Boolean(opts.agent || process.env.ASDLC_AGENT === '1' || process.env.ASDLC_AGENT === 'true');
  if (!isAgentInvocation) {
    assertCleanWorktree(repoRoot, {
      code: 'DIRTY_WORKTREE',
      ignorePaths: changeMetadataPaths(slug),
      hint: 'Commit or stash local changes (including archive/metadata updates) before running `asdlc go/apply`.',
    });
  }
  // Validate V2 Impact precondition before applyGuard prints READY FOR IMPLEMENTATION
  if (!hasTasksYaml && (!routing.impact.found || routing.impact.error)) {
    fail(`Invalid ## Impact envelope for '${slug}': ${routing.impact.error || 'missing ```yaml paths block'}`, {
      code: 'TASKS_YAML_INVALID',
      hint: 'Add a fenced ```yaml paths: block under ## Impact in proposal.md, or omit --runner-mode for V1.',
    });
  }

  const preRunMetaDirty = listDirtyManagedMetaFiles(repoRoot, slug);

  const guardCode = applyGuard(changeId, { ...opts, v2Dag: true });
  if (guardCode !== 0) {
    return guardCode;
  }

  const baseRef = opts.targetBranch ?? opts.protectedBranch ?? resolveDefaultBranch(repoRoot);
  const runnerMode = resolveRunnerMode({ cliMode: opts.runnerMode, repoRoot, baseRef });
  const levelInfo = readEffectiveLevel(repoRoot, slug, { baseRef });
  const isHighRiskL3 = levelInfo?.effectiveLevel === 'L3';
  const forceTaskByTask = Boolean(
    opts.strictTdd
    || opts.worktree
    || opts.inPlace === false
    || (opts.concurrency ?? 1) > 1
    || isHighRiskL3
  );
  const useSingleSession = Boolean(
    opts.singleSession
    || process.env.ASDLC_SINGLE_SESSION === '1'
    || (!forceTaskByTask && opts.singleSession !== false)
  );

  if (useSingleSession) {
    const hCfg = resolveHarnessConfig({
      repoRoot,
      cliHarness: opts.harness,
      cliReviewHarness: opts.reviewHarness || opts.harness,
      cliModel: opts.model,
      cliReviewModel: opts.reviewModel,
    });
    const out = await runSingleSessionChange({
      repoRoot,
      slug,
      baseRef,
      hCfg,
      opts: { ...opts, runnerMode },
    });
    if (out.exitCode !== 0) return out.exitCode;
    const shouldAutoPr = opts.autoPr === true || (runnerMode === 'goal' && opts.autoPr !== false);
    if (shouldAutoPr && !opts.dryRun) {
      const cleanTarget = String(baseRef || 'main').replace(/^origin\//, '');
      const prResult = await createPR(slug, cleanTarget, {
        mode: opts.mode,
        org: opts.org,
        repoRoot,
        runnerMode,
        verbose: Boolean(opts.verbose),
        quiet: Boolean(opts.quiet),
      });
      if (prResult?.url && !opts.json && !opts.quiet) {
        log.ok(`Implementation PR created: ${prResult.url}`);
      }
    }
    return 0;
  }

  const dagPrep = ensureTasksYamlForApply(repoRoot, slug, { requireV2: explicitV2 });
  if (!dagPrep.ready || !dagPrep.path) {
    fail(`Cannot start V2 DAG runner for '${slug}': ${dagPrep.reason || 'tasks.yaml unavailable'}`, {
      code: 'TASKS_YAML_INVALID',
      hint: 'Ensure proposal.md has a valid ## Impact YAML paths block and spec ACs, or pass --guard-only for V1.',
    });
  }
  if (dagPrep.message && !opts.json && !opts.quiet) {
    log.ok(dagPrep.message);
  }

  const out = await runV2ApplyPipeline({
    changeId,
    repoRoot,
    slug,
    tasksYamlPath: dagPrep.path,
    opts: { ...opts, _preRunMetaDirty: preRunMetaDirty },
  });
  return out.exitCode;
}

export function register(program) {
  program
    .command('apply <changeId>')
    .alias('go')
    .description('guard before implementing: the spec must be approved on the protected branch')
    .option('--protected-branch <ref>', 'branch the approved spec must be merged into', 'origin/main')
    .option('--target-branch <ref>', 'target branch to merge into')
    .option('--mode <mode>', 'workflow mode: supervised (default) | spec-first | auto')
    .option('--runner-mode <mode>', 'runner execution mode: guided (default) | goal')
    .option('--harness <name>', 'CLI harness adapter (default: opencode): agy | claude | codex | opencode')
    .option('--review-harness <name>', 'override CLI harness for independent review (defaults to --harness)')
    .option('--model <model>', 'override implementation model for the harness')
    .option('--review-model <model>', 'override review model (defaults to --model)')
    .option('--concurrency <n>', 'max concurrent DAG worker tasks (default: 1)', (v) => (/^\d+$/.test(String(v).trim()) ? Number(v) : NaN), 1)
    .option('--in-place', 'execute serial tasks directly in the main workspace root (default when concurrency=1)')
    .option('--no-in-place', 'disable in-place execution and use an isolated git worktree')
    .option('--worktree', 'run in an isolated git worktree under .asdlc/worktrees (implied when concurrency > 1)')
    .option('--single-session', 'run all tasks continuously in one harness session (default for L0/L1/L2 serial runs)')
    .option('--strict-tdd', 'use legacy task-by-task DAG runner with per-task red/green replay (default for L3)')
    .option('--from-pr <pr>', 'triage review comments from a GitHub PR number or #N')
    .option('--resolve-thread <threadId>', 'reply and resolve a PR review thread (or escalate via --dispute)')
    .option('--commit <sha>', 'commit SHA to cite when resolving a review thread')
    .option('--reply <text>', 'reply summary when resolving a review thread')
    .option('--dispute <reason>', 'mark thread as spec-conflict (forbids auto-resolve and attaches human arbitration label)')
    .option('--dry-run', 'compute triage or resolution plan without calling gh mutations')
    .option('--json', 'output triage or resolution plan as structured JSON')
    .option('--auto-pr', 'explicitly delegate authority to automatically open Implementation PR after verification passes')
    .option('--no-auto-pr', 'disable automatic Implementation PR creation (default)')
    .option('--fix', 'force the PR review auto-fix loop even in agent/read-only contexts')
    .option('--no-fix', 'triage/print PR review findings only; do not run the auto-fix loop')
    .option('--verbose', 'show per-task file events, log paths, ACs, and detailed timings')
    .option('--quiet', 'only show failures, pauses, and the final summary')
    .option('--org <org>', 'GitHub org or GitLab group when auto-creating a missing origin remote')
    .option('--guard-only', 'only run pre-implementation guard checks in terminal without starting the AI TDD loop')
    .addOption(new Option('--agent', 'internal agent runtime marker').hideHelp())
    .option('--repo-root <path>')
    .action(async (changeId, opts) => {
      try {
        process.exitCode = await executeApply(changeId, opts);
      } catch (err) {
        log.error(err?.message || String(err));
        if (err?.hint) log.info(`hint: ${err.hint}`);
        process.exitCode = err?.exitCode || 1;
      }
    });
}
