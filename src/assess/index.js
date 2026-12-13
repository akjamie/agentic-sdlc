import fs from 'node:fs';
import path from 'node:path';
import { changeDir } from '../lib/paths.js';
import { walkFiles } from '../lib/fs.js';
import { HARNESS_RULES_VERSION, ENGINE_VERSION, isChangeMetadataFile } from './rules/builtin.js';
import { evaluateV1Intent } from './vectors/v1_intent.js';
import { evaluateV2Security } from './vectors/v2_security.js';
import { evaluateV3Topology } from './vectors/v3_topology.js';
import { batchAnalyzeFileSemantics } from './semantics.js';
import { decideAssessment } from './decide.js';
import { deriveGovernance } from './governance.js';
import { resolveWorkflowMode } from '../lib/config.js';
import { appendAssessmentRecord, loadLatestAssessment, loadInitialAssessment } from './store.js';
import { renderCheckSummary, renderPRComment, renderLabels } from './render.js';

export { loadRiskHistory, loadLatestAssessment, loadInitialAssessment, loadMaxHistoryLevel } from './store.js';
export { renderCheckSummary, renderPRComment, renderLabels } from './render.js';
export { HARNESS_RULES_VERSION, ENGINE_VERSION, DEFAULT_GOVERNANCE } from './rules/builtin.js';

const PLANNED_EXT_RE = /\.(?:py|js|mjs|cjs|ts|tsx|jsx|go|java|kt|scala|rs|rb|cs|cpp|c|h|sql|proto|graphql|ya?ml|json|toml|sh|ps1)$/i;
const BACKTICK_FILE_RE = /`([A-Za-z0-9_.\-/@]+\.[A-Za-z0-9]+)`/g;
const BULLET_FILE_RE = /^\s*[-*]\s+([A-Za-z0-9_.\-/@]+\.[A-Za-z0-9]+)(?:\s*(?:$|[(:—–-]))/gm;

/**
 * Extracts target repository file paths declared in active spec artifacts
 * (`proposal.md`, `design.md`, `specs/**\/spec.md`), stripping non-target sections
 * (`## Out of Scope`, `## Why`, `## Dependencies & Assumptions`, `## REMOVED`, `## RENAMED`)
 * so `assess({ stage: 'spec' })` detects L2/L3 files BEFORE coding begins.
 */
export function extractPlannedFiles(repoRoot, cdir) {
  if (!repoRoot || !cdir || !fs.existsSync(cdir)) return [];
  const corpusParts = [];

  const propPath = path.join(cdir, 'proposal.md');
  if (fs.existsSync(propPath)) {
    const raw = fs.readFileSync(propPath, 'utf8');
    corpusParts.push(
      raw.replace(/##\s+(?:Out\s+of\s+Scope|Why|Dependencies\s*&\s*Assumptions)\b[\s\S]*?(?=\n##\s+|$)/gi, ''),
    );
  }

  const designPath = path.join(cdir, 'design.md');
  if (fs.existsSync(designPath)) {
    const raw = fs.readFileSync(designPath, 'utf8');
    corpusParts.push(
      raw.replace(/##\s+(?:Out\s+of\s+Scope|Non-Goals)\b[\s\S]*?(?=\n##\s+|$)/gi, ''),
    );
  }

  const specsRoot = path.join(cdir, 'specs');
  if (fs.existsSync(specsRoot)) {
    const specRelFiles = walkFiles(specsRoot).filter((f) => f.endsWith('spec.md'));
    for (const rel of specRelFiles) {
      const raw = fs.readFileSync(path.join(specsRoot, rel), 'utf8');
      corpusParts.push(
        raw.replace(/##\s+(?:Out\s+of\s+Scope|REMOVED\s+Requirements|RENAMED\s+Requirements)\b[\s\S]*?(?=\n##\s+|$)/gi, ''),
      );
    }
  }

  const corpus = corpusParts.join('\n');
  const candidates = new Set();
  for (const m of corpus.matchAll(BACKTICK_FILE_RE)) candidates.add(m[1]);
  for (const m of corpus.matchAll(BULLET_FILE_RE)) candidates.add(m[1]);

  const planned = new Set();
  for (const rawRef of candidates) {
    const ref = String(rawRef).trim().replace(/^\.\//, '').replace(/\\/g, '/');
    if (!ref || ref.startsWith('/') || /^https?:\/\//i.test(ref) || ref.includes('..')) continue;
    if (/[<>^*]/.test(ref) || isChangeMetadataFile(ref)) continue;

    const abs = path.join(repoRoot, ref);
    let existsAsFile = false;
    try {
      existsAsFile = fs.existsSync(abs) && fs.statSync(abs).isFile();
    } catch {
      existsAsFile = false;
    }

    if (existsAsFile || (ref.includes('/') && PLANNED_EXT_RE.test(ref))) {
      planned.add(ref);
    }
  }

  return [...planned];
}

/**
 * Unified Risk Assessment Engine (Specification §7.2)
 * The single implementation point for all stages: new, spec, impl.
 */
export function assess({
  stage = 'new',
  changeId,
  baseRef = null,
  baseSha = 'HEAD',
  headSha = null,
  requirement = '',
  changedFiles = [],
  changeType = null,
  previous = null,
  baseline = null,
  actor = { type: 'system', id: 'asdlc' },
  repoRoot = null,
  persist = true,
  agentContext = null,
  mode = null
} = {}) {
  try {
    const effectiveMode = resolveWorkflowMode({ cliMode: mode, repoRoot, baseRef });
    const prev = previous || (repoRoot && changeId ? loadLatestAssessment(repoRoot, changeId) : null);
    const baseRec = baseline || (repoRoot && changeId ? loadInitialAssessment(repoRoot, changeId) : null);

    // If requirement is empty or for spec stage, load proposal.md and planned target files from change dir
    let effectiveReq = requirement || '';
    let effectiveAgentContext = agentContext;
    let effectiveFiles = changedFiles;
    let isPlannedOnly = false;
    if (repoRoot && changeId) {
      try {
        const cdir = changeDir(repoRoot, changeId);
        const propPath = path.join(cdir, 'proposal.md');
        if (fs.existsSync(propPath)) {
          const propText = fs.readFileSync(propPath, 'utf8');
          effectiveReq = `${effectiveReq}\n${propText}`.trim();
        }

        const hasSubstantiveChanged = Array.isArray(effectiveFiles)
          && effectiveFiles.some((f) => !isChangeMetadataFile(f));
        if (stage === 'spec' && Array.isArray(effectiveFiles) && !hasSubstantiveChanged) {
          const planned = extractPlannedFiles(repoRoot, cdir);
          if (planned.length > 0) {
            effectiveFiles = [...new Set([...effectiveFiles, ...planned])];
            isPlannedOnly = true;
          }
        }

        // Check if change contains agent assessment context (.agent-assess.json or .openspec.yaml assessment)
        if (!effectiveAgentContext) {
          const agentCtxPath = path.join(cdir, '.agent-assess.json');
          if (fs.existsSync(agentCtxPath)) {
            try {
              effectiveAgentContext = JSON.parse(fs.readFileSync(agentCtxPath, 'utf8'));
            } catch { /* ignore parse error */ }
          }
        }
      } catch { /* ignore read failure */ }
    }

    const effectiveBase = baseRef || baseSha;
    const fileSemantics = batchAnalyzeFileSemantics(effectiveFiles, { repoRoot, baseRef: effectiveBase });

    // 1. Evaluate Three Risk Vectors
    const v1 = evaluateV1Intent({ requirement: effectiveReq, changedFiles: effectiveFiles, changeType, agentContext: effectiveAgentContext, stage });
    const v2 = evaluateV2Security({ requirement: effectiveReq, changedFiles: effectiveFiles, repoRoot, baseRef: effectiveBase, fileSemantics, isPlannedOnly });
    const v3 = evaluateV3Topology({ requirement: effectiveReq, changedFiles: effectiveFiles, repoRoot, changeId, baseRef: effectiveBase, fileSemantics });

    // Inferred or provided Change Type
    const effectiveType = changeType || v1.inferredType || 'change';

    // 2. Decide Level, Verdict, Reason Codes
    const decision = decideAssessment({
      stage,
      v1,
      v2,
      v3,
      changedFiles: effectiveFiles,
      previous: prev,
      baseline: baseRec
    });

    // 3. Derive Governance Output Matrix
    const governance = decision.governance || deriveGovernance({
      level: decision.level,
      confidence: decision.confidence,
      mandatory_human_review: decision.mandatory_human_review,
      mode: effectiveMode
    });

    const recordData = {
      timestamp: new Date().toISOString(),
      actor,
      stage,
      role: 'primary',
      compared_to: null,
      status: decision.status,
      verdict: decision.verdict,
      defaulted_cause: null,
      change_type: effectiveType,
      source: {
        base_sha: String(baseSha || 'HEAD'),
        head_sha: headSha ? String(headSha) : null,
        harness_rules_version: HARNESS_RULES_VERSION,
        engine_version: ENGINE_VERSION,
        task_ref: null,
        models: []
      },
      risk: {
        level: decision.level,
        confidence: decision.confidence
      },
      vectors: {
        v1_intent: {
          level: v1.level,
          confidence: v1.confidence,
          evaluator_mode: v1.evaluator_mode || 'heuristic_seed',
          evidence: v1.evidence,
          unresolved: v1.unresolved,
          mandatory_human_review: v1.mandatory_human_review,
          no_signal: v1.no_signal
        },
        v2_security: {
          level: v2.level,
          confidence: v2.confidence,
          evidence: v2.evidence,
          unresolved: v2.unresolved,
          mandatory_human_review: v2.mandatory_human_review,
          no_signal: v2.no_signal
        },
        v3_topology: {
          level: v3.level,
          confidence: v3.confidence,
          evidence: v3.evidence,
          unresolved: v3.unresolved,
          mandatory_human_review: v3.mandatory_human_review,
          no_signal: v3.no_signal
        }
      },
      governance,
      reason_codes: decision.reason_codes,
      observations: [],
      transition: decision.transition
    };

    // 4. Persist if repoRoot and changeId provided
    if (persist && repoRoot && changeId) {
      return appendAssessmentRecord(repoRoot, changeId, recordData);
    }

    return recordData;
  } catch (err) {
    if (err.code === 'ILLEGAL_MODE_DOWNGRADE' || err.code === 'INVALID_WORKFLOW_MODE') {
      throw err;
    }
    // Fallback to Global Default on unexpected exception (§5.5)
    const fallbackDecision = decideAssessment({ stage, error: err, previous });
    const fallbackRecord = {
      timestamp: new Date().toISOString(),
      actor,
      stage,
      role: 'primary',
      compared_to: null,
      status: 'defaulted',
      verdict: 'defaulted',
      defaulted_cause: err.message,
      change_type: changeType || 'change',
      source: {
        base_sha: String(baseSha || 'HEAD'),
        head_sha: headSha ? String(headSha) : null,
        harness_rules_version: HARNESS_RULES_VERSION,
        engine_version: ENGINE_VERSION,
        task_ref: null,
        models: []
      },
      risk: {
        level: fallbackDecision.level,
        confidence: 'low'
      },
      vectors: {
        v1_intent: { level: 'L2', confidence: 'low', evaluator_mode: 'heuristic_seed', evidence: [], unresolved: [err.message], mandatory_human_review: true, no_signal: false },
        v2_security: { level: 'L2', confidence: 'low', evidence: [], unresolved: [err.message], mandatory_human_review: true, no_signal: false },
        v3_topology: { level: 'L2', confidence: 'low', evidence: [], unresolved: [err.message], mandatory_human_review: true, no_signal: false }
      },
      governance: fallbackDecision.governance,
      reason_codes: ['DEFAULTED'],
      observations: [],
      transition: fallbackDecision.transition
    };

    if (persist && repoRoot && changeId) {
      try {
        return appendAssessmentRecord(repoRoot, changeId, fallbackRecord);
      } catch {
        // Return memory record if disk append fails
      }
    }
    return fallbackRecord;
  }
}
