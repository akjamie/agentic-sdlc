import path from 'node:path';
import { exists, readText, writeText } from './fs.js';
import { readYaml } from './yaml.js';
import { changeDir, sddChangeDir } from './paths.js';
import { parseTasksYaml, renderTasksMdProjection, syncNativeTasksMdCheckboxes } from '../run/tasks-schema.js';
import { loadLedger, deriveState, reconcileWithGit, ledgerPath } from '../run/ledger.js';
import { git } from './git.js';

const LEVELS = new Set(['L0', 'L1', 'L2', 'L3']);
const WORKFLOW_MODES = new Set(['single-pr', 'spec-first']);
const CHANGE_STATUSES = new Set(['draft', 'ready_for_impl', 'approved', 'archived']);
const ISSUE_PROVIDERS = new Set(['github', 'jira', 'confluence', 'generic']);
const ISSUE_STATUSES = new Set(['fetched', 'deferred_to_skill']);

function isObj(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function addErr(errors, field, message, code = 'INVALID_VALUE') {
  errors.push({ field, code, message });
}

export function validateOpenSpecMeta(meta, { slug = null } = {}) {
  const errors = [];
  if (!isObj(meta)) {
    addErr(errors, '.openspec.yaml', 'Metadata must be a YAML object', 'INVALID_TYPE');
    return { ok: false, code: 'OPENSPEC_META_INVALID', errors };
  }
  if (meta.schema !== undefined && meta.schema !== 'agentic-repo-change') {
    addErr(errors, 'schema', `Unsupported schema '${meta.schema}'`);
  }
  if (meta.level !== undefined && !LEVELS.has(String(meta.level).toUpperCase())) {
    addErr(errors, 'level', `level must be one of L0..L3 (got '${meta.level}')`);
  }
  if (meta.workflowMode !== undefined && !WORKFLOW_MODES.has(String(meta.workflowMode))) {
    addErr(errors, 'workflowMode', `workflowMode must be single-pr or spec-first (got '${meta.workflowMode}')`);
  }
  if (meta.status !== undefined && !CHANGE_STATUSES.has(String(meta.status))) {
    addErr(errors, 'status', `Unsupported status '${meta.status}'`);
  }
  if (meta.specSha !== undefined && meta.specSha !== null && !/^[0-9a-f]{7,64}$/i.test(String(meta.specSha))) {
    addErr(errors, 'specSha', 'specSha must be a git commit SHA');
  }
  if (meta.targetBranch !== undefined && meta.targetBranch !== null && typeof meta.targetBranch !== 'string') {
    addErr(errors, 'targetBranch', 'targetBranch must be a string');
  }
  if (slug && meta.changeId !== undefined && meta.changeId !== slug) {
    addErr(errors, 'changeId', `changeId '${meta.changeId}' does not match '${slug}'`);
  }
  return {
    ok: errors.length === 0,
    code: errors.length ? 'OPENSPEC_META_INVALID' : null,
    errors,
  };
}

export function validatePolicyObject(policy) {
  const errors = [];
  if (!isObj(policy)) {
    addErr(errors, 'policy', 'Policy must be a YAML object', 'INVALID_TYPE');
    return { ok: false, code: 'POLICY_INVALID', errors };
  }
  if (policy.web_search !== undefined && !['allow', 'deny'].includes(policy.web_search)) {
    addErr(errors, 'web_search', "web_search must be 'allow' or 'deny'");
  }
  if (policy.locked_paths !== undefined && (!Array.isArray(policy.locked_paths) || policy.locked_paths.some((p) => typeof p !== 'string'))) {
    addErr(errors, 'locked_paths', 'locked_paths must be an array of strings');
  }
  const test = policy.test;
  if (test !== undefined) {
    if (!isObj(test)) addErr(errors, 'test', 'test must be an object');
    else {
      if (test.runner !== undefined && (typeof test.runner !== 'string' || !test.runner.trim())) {
        addErr(errors, 'test.runner', 'test.runner must be a non-empty string');
      }
      if (test.allow_unstructured !== undefined && typeof test.allow_unstructured !== 'boolean') {
        addErr(errors, 'test.allow_unstructured', 'test.allow_unstructured must be boolean');
      }
      if (test.task_runner !== undefined && (typeof test.task_runner !== 'string' || !test.task_runner.trim())) {
        addErr(errors, 'test.task_runner', 'test.task_runner must be a non-empty string template');
      }
    }
  }
  const runner = policy.runner;
  if (runner !== undefined) {
    if (!isObj(runner)) addErr(errors, 'runner', 'runner must be an object');
    else {
      if (runner.mode !== undefined && !['guided', 'goal'].includes(runner.mode)) {
        addErr(errors, 'runner.mode', "runner.mode must be 'guided' or 'goal'");
      }
      if (runner.integration_every !== undefined
        && !(Number.isInteger(runner.integration_every) && runner.integration_every >= 0)) {
        addErr(errors, 'runner.integration_every', 'runner.integration_every must be a non-negative integer');
      }
      if (runner.max_task_retries !== undefined
        && !(Number.isInteger(runner.max_task_retries) && runner.max_task_retries >= 0)) {
        addErr(errors, 'runner.max_task_retries', 'runner.max_task_retries must be a non-negative integer');
      }
      if (runner.transient_retries !== undefined
        && !(Number.isInteger(runner.transient_retries) && runner.transient_retries >= 0)) {
        addErr(errors, 'runner.transient_retries', 'runner.transient_retries must be a non-negative integer');
      }
      if (runner.plan_stall_retries !== undefined
        && !(Number.isInteger(runner.plan_stall_retries) && runner.plan_stall_retries >= 0)) {
        addErr(errors, 'runner.plan_stall_retries', 'runner.plan_stall_retries must be a non-negative integer');
      }
    }
  }
  return {
    ok: errors.length === 0,
    code: errors.length ? 'POLICY_INVALID' : null,
    errors,
  };
}

export function validateIntakeIndex(index) {
  const errors = [];
  if (!isObj(index)) {
    addErr(errors, 'intake/index.yaml', 'Intake index must be an object', 'INVALID_TYPE');
    return { ok: false, code: 'INTAKE_INDEX_INVALID', errors };
  }
  if (index.version !== undefined && index.version !== 1) {
    addErr(errors, 'version', 'Unsupported intake index version');
  }
  if (index.changeId !== undefined && typeof index.changeId !== 'string') {
    addErr(errors, 'changeId', 'changeId must be a string');
  }
  if (index.files !== undefined && !Array.isArray(index.files)) {
    addErr(errors, 'files', 'files must be an array');
  }
  if (index.issues !== undefined) {
    if (!Array.isArray(index.issues)) addErr(errors, 'issues', 'issues must be an array');
    else {
      for (const [i, issue] of index.issues.entries()) {
        if (!isObj(issue)) { addErr(errors, `issues[${i}]`, 'issue must be an object'); continue; }
        if (!issue.id) addErr(errors, `issues[${i}].id`, 'issue id is required');
        if (issue.provider && !ISSUE_PROVIDERS.has(issue.provider)) {
          addErr(errors, `issues[${i}].provider`, `unsupported provider '${issue.provider}'`);
        }
        if (issue.status && !ISSUE_STATUSES.has(issue.status)) {
          addErr(errors, `issues[${i}].status`, `unsupported status '${issue.status}'`);
        }
        if (issue.snapshot && typeof issue.snapshot !== 'string') {
          addErr(errors, `issues[${i}].snapshot`, 'snapshot path must be a string');
        }
        if (issue.sha256 && !/^[0-9a-f]{64}$/i.test(String(issue.sha256))) {
          addErr(errors, `issues[${i}].sha256`, 'sha256 must be a 64-char hex digest');
        }
        if (issue.provider === 'generic' && issue.status === 'fetched') {
          addErr(errors, `issues[${i}]`, 'generic provider cannot be marked fetched', 'UNRESOLVED_EXTERNAL_REF');
        }
      }
    }
  }
  return {
    ok: errors.length === 0,
    code: errors.length ? 'INTAKE_INDEX_INVALID' : null,
    errors,
  };
}

export function validateReviewCredential(review) {
  const errors = [];
  if (!isObj(review)) {
    addErr(errors, 'review', 'Review credential must be an object', 'INVALID_TYPE');
    return { ok: false, code: 'REVIEW_CREDENTIAL_INVALID', errors };
  }
  if (!review.headSha || typeof review.headSha !== 'string') {
    addErr(errors, 'review.headSha', 'review credential must bind a headSha');
  }
  if (!['APPROVE', 'REQUEST_CHANGES'].includes(String(review.verdict || '').toUpperCase())) {
    addErr(errors, 'review.verdict', 'review verdict must be APPROVE or REQUEST_CHANGES');
  }
  if (review.diffDigest !== undefined && review.diffDigest !== null && !/^sha256:[0-9a-f]{64}$/i.test(String(review.diffDigest))) {
    addErr(errors, 'review.diffDigest', 'diffDigest must be a sha256 digest');
  }
  return {
    ok: errors.length === 0,
    code: errors.length ? 'REVIEW_CREDENTIAL_INVALID' : null,
    errors,
  };
}

export function validateChangeContracts({ repoRoot, slug }) {
  const cdir = changeDir(repoRoot, slug);
  const checks = [];
  const add = (name, ok, detail, code = null) => checks.push({ name, status: ok ? 'pass' : 'fail', detail, code });
  if (!exists(cdir)) {
    add('change', false, `change '${slug}' not found`, 'CHANGE_NOT_FOUND');
    return { ok: false, checks, errors: checks.filter((c) => c.status === 'fail') };
  }

  const metaPath = path.join(cdir, '.openspec.yaml');
  if (exists(metaPath)) {
    try {
      const meta = readYaml(metaPath);
      const res = validateOpenSpecMeta(meta, { slug });
      add('openspec-meta', res.ok, res.ok ? 'valid' : res.errors.map((e) => `${e.field}: ${e.message}`).join('; '), res.code);
    } catch (err) {
      add('openspec-meta', false, `parse failed: ${err.message}`, 'OPENSPEC_META_INVALID');
    }
  } else {
    add('openspec-meta', false, '.openspec.yaml missing', 'OPENSPEC_META_MISSING');
  }

  const tasksYamlPath = path.join(sddChangeDir(repoRoot, slug), 'tasks.yaml');
  let tasksDoc = null;
  if (exists(tasksYamlPath)) {
    const parsed = parseTasksYaml(readText(tasksYamlPath));
    if (parsed.ok) {
      tasksDoc = parsed.doc;
      add('tasks-yaml', true, `${(parsed.doc.tasks || []).length} task(s)`);
    } else {
      add('tasks-yaml', false, parsed.errors.join('; '), 'TASKS_YAML_INVALID');
    }
  } else if (exists(path.join(cdir, 'tasks.md'))) {
    add('tasks-yaml', true, 'not compiled yet');
  } else {
    add('tasks-yaml', false, 'tasks.yaml/tasks.md missing', 'TASKS_MISSING');
  }

  const policyPath = path.join(repoRoot, '.sdd', 'policy.yaml');
  if (exists(policyPath)) {
    try {
      const parsedPolicy = readYaml(policyPath) ?? {};
      const res = validatePolicyObject(parsedPolicy);
      add('policy', res.ok, res.ok ? 'valid' : res.errors.map((e) => `${e.field}: ${e.message}`).join('; '), res.code);
    } catch (err) {
      add('policy', false, `parse failed: ${err.message}`, 'POLICY_INVALID');
    }
  } else {
    add('policy', true, 'defaults (no .sdd/policy.yaml)');
  }

  const intakePath = path.join(cdir, 'intake', 'index.yaml');
  if (exists(intakePath)) {
    try {
      const parsedIntake = readYaml(intakePath);
      const res = validateIntakeIndex(parsedIntake);
      add('intake', res.ok, res.ok ? 'valid' : res.errors.map((e) => `${e.field}: ${e.message}`).join('; '), res.code);
    } catch (err) {
      add('intake', false, `parse failed: ${err.message}`, 'INTAKE_INDEX_INVALID');
    }
  }

  const ledgerFile = ledgerPath(repoRoot, slug);
  if (exists(ledgerFile)) {
    try {
      const events = loadLedger(repoRoot, slug);
      add('ledger', true, `${events.length} hash-chained event(s)`);
      if (tasksDoc) {
        const state = deriveState(events, tasksDoc);
        const rec = reconcileWithGit(state, repoRoot);
        add('ledger-git', rec.downgraded.length === 0,
          rec.downgraded.length ? `missing commit(s) for ${rec.downgraded.join(', ')}` : 'commits present',
          rec.downgraded.length ? 'LEDGER_GIT_MISMATCH' : null);
        if (state.review) {
          const rv = validateReviewCredential(state.review);
          add('review-credential', rv.ok,
            rv.ok ? `bound to ${state.review.headSha.slice(0, 8)}` : rv.errors.map((e) => `${e.field}: ${e.message}`).join('; '),
            rv.code);
          if (rv.ok) {
            const headCommit = (git(['rev-parse', 'HEAD'], repoRoot, { allowFail: true }) || '').trim();
            const intHead = state.run?.integrationBranch
              ? (git(['rev-parse', state.run.integrationBranch], repoRoot, { allowFail: true }) || '').trim()
              : null;
            const matches = state.review.headSha === headCommit || Boolean(intHead && state.review.headSha === intHead);
            add('review-binding', matches,
              matches
                ? `credential matches current head ${String(headCommit || intHead).slice(0, 8)}`
                : `review credential is stale (reviewed ${state.review.headSha.slice(0, 8)}, current ${String(headCommit || intHead || '').slice(0, 8)})`,
              matches ? null : 'REVIEW_CREDENTIAL_STALE');
          }
        }
        const tasksList = Object.values(state.tasks);
        const allDone = tasksList.every((t) => t.status === 'done' || t.status === 'skipped');
        const tasksPath = path.join(cdir, 'tasks.md');
        const unchecked = exists(tasksPath)
          ? (readText(tasksPath).match(/^\s*-\s+\[\s\]/gm) || []).length
          : 0;
        add('tasks-md-sync', !(allDone && unchecked > 0),
          allDone && unchecked > 0 ? `${unchecked} unchecked task(s) despite completed ledger` : 'in sync',
          allDone && unchecked > 0 ? 'TASKS_MD_OUT_OF_SYNC' : null);
      }
    } catch (err) {
      add('ledger', false, err.message, err.code || 'LEDGER_INVALID');
    }
  }
  const errors = checks.filter((c) => c.status === 'fail');
  return { ok: errors.length === 0, checks, errors };
}

/**
 * Deterministic repair for generated state drift (no LLM involved):
 * - rebuild tasks.md projection from tasks.yaml + ledger when ledger says all tasks done.
 * Returns { repaired: string[], notes: string[] }.
 */
export function repairChangeState({ repoRoot, slug }) {
  const repaired = [];
  const notes = [];
  const cdir = changeDir(repoRoot, slug);
  if (!exists(cdir)) return { repaired, notes };
  const tasksYamlPath = path.join(sddChangeDir(repoRoot, slug), 'tasks.yaml');
  const ledgerFile = ledgerPath(repoRoot, slug);
  if (!exists(tasksYamlPath) || !exists(ledgerFile)) return { repaired, notes };
  const parsed = parseTasksYaml(readText(tasksYamlPath));
  if (!parsed.ok) {
    notes.push(`tasks.yaml invalid: ${parsed.errors.join('; ')}`);
    return { repaired, notes };
  }
  const events = loadLedger(repoRoot, slug);
  const state = deriveState(events, parsed.doc);
  const rec = reconcileWithGit(state, repoRoot);
  if (rec.downgraded.length > 0) {
    notes.push(`ledger/git mismatch: ${rec.downgraded.join(', ')}`);
    return { repaired, notes };
  }
  const allDone = Object.values(state.tasks).every((t) => t.status === 'done' || t.status === 'skipped');
  if (!allDone) return { repaired, notes };
  const tasksPath = path.join(cdir, 'tasks.md');
  if (!exists(tasksPath)) {
    writeText(tasksPath, renderTasksMdProjection(slug, parsed.doc, state));
    repaired.push('tasks.md(rebuilt)');
    return { repaired, notes };
  }
  const existing = readText(tasksPath);
  const unchecked = (existing.match(/^\s*-\s+\[\s\]/gm) || []).length;
  if (unchecked === 0) return { repaired, notes };
  const next = existing.includes('[READ-ONLY PROJECTION]')
    ? renderTasksMdProjection(slug, parsed.doc, state)
    : syncNativeTasksMdCheckboxes(existing, parsed.doc, state);
  if (next !== existing) {
    writeText(tasksPath, next);
    repaired.push('tasks.md(sync-checkboxes)');
  }
  return { repaired, notes };
}

export function readMetaFileStrict(metaPath, { slug = null } = {}) {
  if (!exists(metaPath)) return { ok: false, code: 'OPENSPEC_META_MISSING', errors: [{ field: '.openspec.yaml', code: 'MISSING', message: 'file missing' }] };
  try {
    const meta = readYaml(metaPath);
    return validateOpenSpecMeta(meta, { slug });
  } catch (err) {
    return { ok: false, code: 'OPENSPEC_META_INVALID', errors: [{ field: '.openspec.yaml', code: 'PARSE_ERROR', message: err.message }] };
  }
}
