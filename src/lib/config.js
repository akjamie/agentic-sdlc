import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { readYaml, stringifyYaml } from './yaml.js';
import { loadPolicy } from './policy.js';
import { fail } from './errors.js';

export const GLOBAL_CONFIG_DIR = path.join(os.homedir(), '.asdlc');
export const GLOBAL_CONFIG_FILE = path.join(GLOBAL_CONFIG_DIR, 'config.yaml');

export const VALID_WORKFLOW_MODES = ['supervised', 'spec-first', 'auto'];
export const DEFAULT_WORKFLOW_MODE = 'supervised';

export const VALID_RUNNER_MODES = ['goal', 'guided'];
export const DEFAULT_RUNNER_MODE = 'guided';
export const VALID_HARNESSES = ['agy', 'claude', 'codex', 'opencode'];
export const DEFAULT_HARNESS = 'opencode';

export function validateHarness(name) {
  const norm = String(name ?? '').toLowerCase().trim();
  if (!VALID_HARNESSES.includes(norm)) {
    fail(`Invalid harness '${name}'. Supported harnesses: ${VALID_HARNESSES.join(', ')}`, {
      code: 'INVALID_HARNESS',
      hint: `Choose one of: ${VALID_HARNESSES.join(', ')}.`,
    });
  }
  return norm;
}

/**
 * Resolves harness & role models across:
 * CLI > Env > Repo (.sdlc/policy.yaml) > Global (~/.asdlc/config.yaml) > Default ('opencode').
 *
 * Fallback rules:
 * - `runner.harness` defaults to 'opencode'.
 * - `runner.review.harness` falls back to resolved `runner.harness` when unset.
 * - `runner.model` (or `runner.impl_model`) defaults to null (harness default).
 * - `runner.review.model` (or `runner.review_model`) falls back to resolved `implModel` when unset.
 */
export function resolveHarnessConfig({
  cliHarness = null,
  cliReviewHarness = null,
  cliImplModel = null,
  cliReviewModel = null,
  repoPolicy = null,
  repoRoot = null,
  globalConfig = null,
  baseRef = null,
  customGlobalPath = null,
} = {}) {
  let pol = repoPolicy;
  if (!pol && repoRoot) {
    try {
      pol = loadPolicy(repoRoot, { baseRef });
    } catch { /* ignore */ }
  }
  const globalCfg = globalConfig || loadGlobalConfig(customGlobalPath || GLOBAL_CONFIG_FILE);

  const explicitHarness =
    cliHarness ||
    process.env.ASDLC_HARNESS ||
    pol?.runner?.harness ||
    globalCfg?.runner?.harness ||
    null;

  const harnessExplicit = Boolean(explicitHarness);
  const harness = explicitHarness ? validateHarness(explicitHarness) : DEFAULT_HARNESS;

  const rawReviewHarness =
    cliReviewHarness ||
    process.env.ASDLC_REVIEW_HARNESS ||
    pol?.runner?.review?.harness ||
    globalCfg?.runner?.review?.harness ||
    null;
  const reviewHarness = rawReviewHarness ? validateHarness(rawReviewHarness) : harness;

  const implModel =
    cliImplModel ||
    process.env.ASDLC_IMPL_MODEL ||
    process.env.ASDLC_MODEL ||
    pol?.runner?.model ||
    pol?.runner?.impl_model ||
    globalCfg?.runner?.model ||
    globalCfg?.runner?.impl_model ||
    null;

  const reviewModel =
    cliReviewModel ||
    process.env.ASDLC_REVIEW_MODEL ||
    pol?.runner?.review?.model ||
    pol?.runner?.review_model ||
    globalCfg?.runner?.review?.model ||
    globalCfg?.runner?.review_model ||
    implModel;

  return {
    harness,
    harnessExplicit,
    reviewHarness,
    implModel,
    reviewModel,
  };
}

export function validateRunnerMode(mode) {
  if (!mode) return DEFAULT_RUNNER_MODE;
  const norm = String(mode).toLowerCase().trim();
  if (!VALID_RUNNER_MODES.includes(norm)) {
    fail(`Invalid runner mode '${mode}'. Allowed modes: goal, guided`, {
      code: 'INVALID_RUNNER_MODE',
      hint: "Choose 'goal' or 'guided'.",
    });
  }
  return norm;
}

/**
 * Resolves `runner.mode` across CLI > Env > Repo > Global > Default ('guided'),
 * and enforces the risk legality matrix:
 * - L0 / L1 (with non-low confidence & no mandatoryHumanReview): 'goal' or 'guided'
 * - L2 / L3 / low confidence / mandatoryHumanReview: 'guided' only.
 */
export function resolveRunnerMode({
  cliMode = null,
  envMode = null,
  repoPolicy = null,
  repoRoot = null,
  globalConfig = null,
  baseRef = null,
  customGlobalPath = null,
  riskLevel = null,
  confidence = null,
  mandatoryHumanReview = false,
} = {}) {
  let repoMode = repoPolicy?.runner?.mode ?? null;
  if (!repoMode && repoRoot) {
    try {
      const pol = loadPolicy(repoRoot, { baseRef });
      repoMode = pol?.runner?.mode ?? null;
    } catch { /* ignore */ }
  }

  let requested;
  if (cliMode) {
    requested = validateRunnerMode(cliMode);
  } else if (envMode || process.env.ASDLC_RUNNER_MODE) {
    requested = validateRunnerMode(envMode || process.env.ASDLC_RUNNER_MODE);
  } else if (repoMode) {
    requested = validateRunnerMode(repoMode);
  } else {
    const globalCfg = globalConfig || loadGlobalConfig(customGlobalPath || GLOBAL_CONFIG_FILE);
    const gMode = globalCfg?.runner?.mode ?? null;
    requested = gMode ? validateRunnerMode(gMode) : DEFAULT_RUNNER_MODE;
  }

  const lvl = riskLevel ? String(riskLevel).toUpperCase() : null;
  const conf = confidence ? String(confidence).toLowerCase() : null;
  const goalForbidden =
    !lvl ||
    lvl === 'L2' ||
    lvl === 'L3' ||
    conf === 'low' ||
    Boolean(mandatoryHumanReview);

  if (requested === 'goal' && goalForbidden) {
    const reasons = [];
    if (!lvl) reasons.push('risk=unknown');
    if (lvl === 'L2' || lvl === 'L3') reasons.push(`risk=${lvl}`);
    if (conf === 'low') reasons.push('confidence=low');
    if (mandatoryHumanReview) reasons.push('mandatory_human_review=true');
    if (cliMode) {
      fail(`runner.mode 'goal' is forbidden for this change (${reasons.join(', ')}); must use 'guided'`, {
        code: 'ILLEGAL_RUNNER_MODE',
        hint: "Use `--runner-mode guided` or `asdlc config set runner.mode guided`.",
      });
    }
    return 'guided';
  }

  return requested;
}

export const MODE_RANK = {
  auto: 1,
  supervised: 2,
  'spec-first': 3
};

/**
 * Loads machine-level global config from ~/.asdlc/config.yaml.
 * Returns empty object if file does not exist or fails to parse.
 */
export function loadGlobalConfig(configPath = GLOBAL_CONFIG_FILE) {
  if (configPath === GLOBAL_CONFIG_FILE && process.env.NODE_TEST_CONTEXT) {
    return {};
  }
  try {
    if (fs.existsSync(configPath)) {
      const parsed = readYaml(configPath);
      return parsed && typeof parsed === 'object' ? parsed : {};
    }
  } catch {
    // Ignore read errors, fall back to empty config
  }
  return {};
}

/**
 * Writes machine-level global config to ~/.asdlc/config.yaml with 0600 permissions.
 */
export function saveGlobalConfig(config, configPath = GLOBAL_CONFIG_FILE) {
  const dir = path.dirname(configPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const text = stringifyYaml(config);
  fs.writeFileSync(configPath, text, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(configPath, 0o600);
  } catch {
    // Best-effort chmod on Windows platforms
  }
}

/**
 * Validates whether a mode string is valid.
 * Fails closed if 'single-pr' (internal topology, not configurable mode) or unknown string.
 */
export function validateWorkflowMode(mode) {
  if (!mode) return DEFAULT_WORKFLOW_MODE;
  const norm = String(mode).toLowerCase().trim();
  if (norm === 'single-pr') {
    fail("Configured mode cannot be 'single-pr'. Valid modes are: 'supervised', 'spec-first', 'auto'. Single-PR is an internal topology granted to L0/L1 changes.", {
      code: 'INVALID_WORKFLOW_MODE',
      hint: "Use 'supervised' (default), 'spec-first', or 'auto'."
    });
  }
  if (!VALID_WORKFLOW_MODES.includes(norm)) {
    fail(`Invalid workflow mode '${mode}'. Allowed modes: supervised, spec-first, auto`, {
      code: 'INVALID_WORKFLOW_MODE',
      hint: "Choose one of 'supervised', 'spec-first', 'auto'."
    });
  }
  return norm;
}

/**
 * Resolves the effective workflow mode across the 5-tier precedence chain:
 * CLI (--mode) > Env (ASDLC_WORKFLOW_MODE) > Repo (.sdlc/policy.yaml) > Global (~/.asdlc/config.yaml) > Default ('supervised')
 *
 * Enforces monotonic policy tightening against repo floor:
 * If repo policy specifies a workflow_mode floor (e.g. 'supervised' or 'spec-first'),
 * any higher-tier setting cannot downgrade security below that floor (fails with ILLEGAL_MODE_DOWNGRADE).
 */
export function resolveWorkflowMode({
  cliMode = null,
  envMode = null,
  repoPolicy = null,
  repoRoot = null,
  globalConfig = null,
  baseRef = null,
  customGlobalPath = null
} = {}) {
  // 1. Resolve Repo Floor
  let repoMode = repoPolicy?.workflow_mode ?? repoPolicy?.workflow?.mode ?? null;
  if (!repoMode && repoRoot) {
    try {
      const pol = loadPolicy(repoRoot, { baseRef });
      repoMode = pol?.workflow_mode ?? pol?.workflow?.mode ?? null;
    } catch {
      // ignore
    }
  }
  const repoFloor = repoMode ? validateWorkflowMode(repoMode) : null;

  // 2. Resolve requested mode by precedence:
  // CLI > Env > Repo > Global > Default
  let requestedMode = null;
  let source = null;

  if (cliMode) {
    requestedMode = validateWorkflowMode(cliMode);
    source = 'CLI';
  } else if (envMode || process.env.ASDLC_WORKFLOW_MODE) {
    requestedMode = validateWorkflowMode(envMode || process.env.ASDLC_WORKFLOW_MODE);
    source = 'Env';
  } else if (repoFloor) {
    requestedMode = repoFloor;
    source = 'Repo';
  } else {
    const globalCfg = globalConfig || loadGlobalConfig(customGlobalPath || GLOBAL_CONFIG_FILE);
    const globalMode = globalCfg?.workflow_mode ?? globalCfg?.workflow?.mode ?? null;
    if (globalMode) {
      requestedMode = validateWorkflowMode(globalMode);
      source = 'Global';
    } else {
      requestedMode = DEFAULT_WORKFLOW_MODE;
      source = 'Default';
    }
  }

  // 3. Enforce monotonic policy tightening against Repo Floor:
  // spec-first (3) > supervised (2) > auto (1)
  if (repoFloor && source !== 'Repo') {
    const requestedRank = MODE_RANK[requestedMode] ?? 0;
    const floorRank = MODE_RANK[repoFloor] ?? 0;
    if (requestedRank < floorRank) {
      fail(`cannot downgrade workflow mode to '${requestedMode}': repository policy enforces '${repoFloor}' as minimum security floor`, {
        code: 'ILLEGAL_MODE_DOWNGRADE',
        hint: `Repository policy (.sdlc/policy.yaml) sets a minimum floor of '${repoFloor}'. You may tighten it to stricter modes, but cannot relax it.`
      });
    }
  }

  return requestedMode;
}

const GIT_ORG_RE = /^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*$/;

/**
 * Validate a GitHub organization or GitLab group/subgroup path for `git.org`.
 */
export function validateGitOrg(val) {
  const s = String(val ?? '').trim();
  if (!s || !GIT_ORG_RE.test(s) || s.includes('..')) {
    fail(`invalid git.org '${val}': must be a valid organization or group slug (e.g. 'my-org' or 'group/subgroup')`, {
      code: 'INVALID_CONFIG',
      hint: 'Use `asdlc config set git.org <org-name>` without URLs or trailing slashes.',
    });
  }
  return s;
}

/**
 * Resolve default remote organization/group for creating new repositories:
 *   CLI (--org) > Env (ASDLC_GIT_ORG) > Global (~/.asdlc/config.yaml git.org) > null (personal account)
 */
export function resolveGitOrg({
  cliOrg = null,
  envOrg = null,
  globalConfig = null,
  customGlobalPath = null,
} = {}) {
  const raw = cliOrg
    || envOrg
    || process.env.ASDLC_GIT_ORG
    || (globalConfig || loadGlobalConfig(customGlobalPath || GLOBAL_CONFIG_FILE))?.git?.org
    || null;
  return raw ? validateGitOrg(raw) : null;
}
