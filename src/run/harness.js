import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { sddRunDir } from '../lib/paths.js';
import { git } from '../lib/git.js';
import { fail } from '../lib/errors.js';
import { spawnSupervised } from './process.js';
import { appendEvent, loadLedger, deriveState } from './ledger.js';
import { parseTasksYaml } from './tasks-schema.js';
import { createTaskWorktree, removeTaskWorktree, checkWorktreeScope, mergeTaskNoFf } from './worktree.js';

function redactSecrets(text) {
  return String(text ?? '')
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{10,})\b/g, 'ghp_***REDACTED***')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/g, 'sk-***REDACTED***')
    .replace(/\b(AKIA[0-9A-Z]{16})\b/g, 'AKIA***REDACTED***')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{10,}/gi, '$1***REDACTED***');
}

function parseJsonOutput(stdout) {
  const trimmed = String(stdout ?? '').trim();
  if (!trimmed) return { text: '', sessionId: null, json: null };
  try {
    const parsed = JSON.parse(trimmed);
    return {
      text: parsed.result || parsed.response || parsed.text || trimmed,
      sessionId: parsed.session_id || parsed.sessionId || parsed.conversationId || null,
      json: parsed,
    };
  } catch {
    return { text: trimmed, sessionId: null, json: null };
  }
}

export const HARNESS_ADAPTERS = {
  agy: {
    id: 'agy',
    name: 'Antigravity CLI',
    command: 'agy',
    probeArgs: ['--version'],
    useStdin: true,
    buildArgs({ model, role }) {
      const args = ['-p', '--output-format', 'json', '--dangerously-skip-permissions'];
      if (role === 'review') args.push('--new-project');
      if (model) args.push('--model', model);
      return args;
    },
    parseOutput: parseJsonOutput,
  },
  claude: {
    id: 'claude',
    name: 'Claude Code CLI',
    command: 'claude',
    probeArgs: ['--version'],
    useStdin: true,
    buildArgs({ model }) {
      const args = ['-p', '--output-format', 'json', '--dangerously-skip-permissions'];
      if (model) args.push('--model', model);
      return args;
    },
    parseOutput: parseJsonOutput,
  },
  codex: {
    id: 'codex',
    name: 'Codex CLI',
    command: 'codex',
    probeArgs: ['--version'],
    useStdin: true,
    buildArgs({ model, role }) {
      if (role === 'review') return ['review', '-'];
      const args = ['exec', '--full-auto'];
      if (model) args.push('--model', model);
      args.push('-');
      return args;
    },
    parseOutput: parseJsonOutput,
  },
  opencode: {
    id: 'opencode',
    name: 'OpenCode CLI',
    command: 'opencode',
    probeArgs: ['--version'],
    useStdin: true,
    buildArgs({ model }) {
      const args = ['run', '--auto', '--format', 'json'];
      if (model) args.push('--model', model);
      return args;
    },
    parseOutput: parseJsonOutput,
  },
};

export const VALID_HARNESSES = Object.keys(HARNESS_ADAPTERS);

export function getHarnessAdapter(name) {
  const norm = String(name ?? '').toLowerCase().trim();
  const adapter = HARNESS_ADAPTERS[norm];
  if (!adapter) {
    fail(`Unknown harness '${name}'. Supported harnesses: ${VALID_HARNESSES.join(', ')}`, {
      code: 'INVALID_HARNESS',
      hint: `Set a supported harness via \`asdlc config set runner.harness <${VALID_HARNESSES.join('|')}>\`.`,
    });
  }
  return adapter;
}

/**
 * Probe whether a harness binary is installed and responds to --version.
 */
export async function probeHarness(name, { timeoutMs = 5000 } = {}) {
  const adapter = getHarnessAdapter(name);
  const res = await spawnSupervised(adapter.command, adapter.probeArgs, {
    timeoutMs,
    shell: process.platform === 'win32',
  });

  if (res.timedOut) {
    return { ok: false, harness: adapter.id, command: adapter.command, version: null, error: 'probe timed out' };
  }
  if (res.exitCode !== 0) {
    const errText = (res.stderr || res.stdout || '').trim().split(/\r?\n/)[0] || `exit ${res.exitCode}`;
    return { ok: false, harness: adapter.id, command: adapter.command, version: null, error: errText };
  }

  const version = (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || 'available';
  return { ok: true, harness: adapter.id, command: adapter.command, version, error: null };
}

/**
 * Synchronous harness probe for `asdlc doctor`.
 */
export function probeHarnessSync(name, { timeoutMs = 5000 } = {}) {
  const adapter = getHarnessAdapter(name);
  const res = spawnSync(adapter.command, adapter.probeArgs, {
    encoding: 'utf8',
    timeout: timeoutMs,
    shell: process.platform === 'win32',
    windowsHide: true,
  });

  if (res.error || res.status !== 0) {
    const errText = res.error?.message || (res.stderr || res.stdout || '').trim().split(/\r?\n/)[0] || `exit ${res.status}`;
    return { ok: false, harness: adapter.id, command: adapter.command, version: null, error: errText };
  }

  const version = (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || 'available';
  return { ok: true, harness: adapter.id, command: adapter.command, version, error: null };
}

/**
 * Invoke a configured harness non-interactively, capturing redacted diagnostics to logPath.
 * Fails closed on non-zero exit, timeout, or abort (never silently switches harness/model).
 */
export async function invokeHarness({
  harness,
  role = 'impl',
  model = null,
  prompt,
  cwd,
  env = {},
  timeoutMs = 300000,
  signal = null,
  logPath = null,
  adapterOverride = null,
}) {
  const adapter = adapterOverride || getHarnessAdapter(harness);
  const args = adapter.buildArgs({ prompt, model, role });
  const input = adapter.useStdin ? prompt : null;

  const useShell = process.platform === 'win32' && !path.isAbsolute(adapter.command) && adapter.command !== 'agy';
  const res = await spawnSupervised(adapter.command, args, {
    cwd,
    env,
    timeoutMs,
    signal,
    input,
    shell: useShell,
  });

  const parsed = adapter.parseOutput ? adapter.parseOutput(res.stdout) : parseJsonOutput(res.stdout);

  if (logPath) {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const logContent = [
      `harness: ${adapter.id}`,
      `role: ${role}`,
      `model: ${model || '(default)'}`,
      `exitCode: ${res.exitCode}`,
      `timedOut: ${res.timedOut}`,
      `aborted: ${res.aborted}`,
      `durationMs: ${res.durationMs}`,
      `sessionId: ${parsed.sessionId || 'none'}`,
      '--- STDOUT ---',
      redactSecrets(res.stdout),
      '--- STDERR ---',
      redactSecrets(res.stderr),
    ].join('\n');
    fs.writeFileSync(logPath, `${logContent}\n`, 'utf8');
  }

  if (res.aborted) {
    fail(`Harness '${adapter.id}' aborted`, { code: 'ABORTED' });
  }
  if (res.timedOut) {
    fail(`Harness '${adapter.id}' timed out after ${timeoutMs}ms`, { code: 'HARNESS_TIMEOUT' });
  }
  if (res.exitCode !== 0) {
    const snippet = redactSecrets(res.stderr || res.stdout).trim().slice(0, 300);
    fail(`Harness '${adapter.id}' exited with code ${res.exitCode}${snippet ? `: ${snippet}` : ''}`, {
      code: 'HARNESS_FAILED',
      hint: logPath ? `Inspect diagnostic log at ${logPath}` : undefined,
    });
  }

  return {
    harness: adapter.id,
    role,
    model,
    sessionId: parsed.sessionId,
    text: parsed.text,
    json: parsed.json,
    durationMs: res.durationMs,
  };
}

export function buildTaskPrompt({ slug, task, worktreePath }) {
  return [
    `You are executing task ${task.id} for OpenSpec change '${slug}' inside isolated worktree: ${worktreePath}.`,
    `Title: ${task.title}`,
    `Acceptance Criteria: ${(task.ac || []).join(', ')}`,
    `Allowed Scope (strictly enforced): ${(task.scope || []).join(', ')}`,
    '',
    'Instructions:',
    '1. Only modify files matching the Allowed Scope above.',
    '2. Follow TDD: write/update tests first, verify failure, implement minimal code, verify tests pass.',
    '3. Commit your verified changes to the current task branch in this worktree.',
    '4. Do NOT edit openspec/changes/*/proposal.md, specs/**, or tasks.yaml.',
  ].join('\n');
}

/**
 * Create a `runChangeDag`-compatible executor backed by a CLI harness adapter.
 */
export function createHarnessExecutor({
  harness,
  model = null,
  repoRoot,
  slug,
  runId = null,
  adapterOverride = null,
}) {
  return async ({ task, worktreePath, baseSha, runId: activeRunId, env, signal }) => {
    const effectiveRunId = activeRunId || runId || 'run';
    const logPath = path.join(sddRunDir(repoRoot, slug, effectiveRunId), `${task.id}.log`);
    const prompt = buildTaskPrompt({ slug, task, worktreePath });

    const out = await invokeHarness({
      harness,
      role: 'impl',
      model,
      prompt,
      cwd: worktreePath,
      env,
      timeoutMs: task.timeoutMs ?? 300000,
      signal,
      logPath,
      adapterOverride,
    });

    const aheadCount = Number(
      (git(['rev-list', '--count', `${baseSha}..HEAD`], worktreePath, { allowFail: true }) || '0').trim()
    );
    if (!Number.isFinite(aheadCount) || aheadCount < 1) {
      return { blocked: true, reason: 'harness_produced_no_commits' };
    }

    const greenCommit = (git(['rev-parse', 'HEAD'], worktreePath, { allowFail: true }) || '').trim();
    return {
      greenCommit,
      sessionId: out.sessionId,
    };
  };
}

function parseReviewVerdict(out) {
  if (out?.json?.verdict) {
    const v = String(out.json.verdict).toUpperCase().trim();
    if (v === 'APPROVE' || v === 'REQUEST_CHANGES') return v;
  }
  const m = String(out?.text ?? '').match(/\b(APPROVE|REQUEST_CHANGES)\b/i);
  return m ? m[1].toUpperCase() : null;
}

/**
 * Run an isolated independent review session (`Player != Referee`) over the
 * integrated branch diff and record the bound credential in `.sdd/` ledger.
 * Skips re-running if a valid credential already exists for the same headSha + diffDigest.
 */
export async function invokeReviewSession({
  harness,
  model = null,
  repoRoot,
  slug,
  runId,
  integrationBranch,
  baseRef = 'HEAD',
  timeoutMs = 300000,
  adapterOverride = null,
}) {
  const headSha = (git(['rev-parse', integrationBranch], repoRoot, { allowFail: true }) || '').trim();
  const diffText = git(['diff', `${baseRef}..${integrationBranch}`], repoRoot, { allowFail: true }) || '';
  const diffDigest = `sha256:${crypto.createHash('sha256').update(diffText, 'utf8').digest('hex')}`;

  const existing = deriveState(loadLedger(repoRoot, slug));
  if (existing.review && existing.review.headSha === headSha && existing.review.diffDigest === diffDigest) {
    return { skipped: true, ...existing.review };
  }

  const prompt = [
    `You are an independent code reviewer (Player != Referee) for change '${slug}'.`,
    `Review the full diff below for spec conformance, correctness, security, and test fidelity.`,
    `Respond with JSON or text containing verdict: APPROVE or REQUEST_CHANGES.`,
    '',
    '```diff',
    diffText,
    '```',
  ].join('\n');

  const logPath = path.join(sddRunDir(repoRoot, slug, runId || 'review'), 'independent-review.log');
  const out = await invokeHarness({
    harness,
    role: 'review',
    model,
    prompt,
    cwd: repoRoot,
    timeoutMs,
    logPath,
    adapterOverride,
  });

  const verdict = parseReviewVerdict(out);
  if (!verdict) {
    fail(`Independent review harness '${harness}' returned unparseable verdict`, {
      code: 'REVIEW_UNPARSEABLE',
      hint: `Inspect diagnostic log at ${logPath}`,
    });
  }

  appendEvent(repoRoot, slug, {
    runId: runId || 'review',
    type: 'review.recorded',
    payload: {
      headSha,
      diffDigest,
      harness,
      model: model || null,
      sessionId: out.sessionId || null,
      verdict,
    },
  });

  return {
    skipped: false,
    headSha,
    diffDigest,
    harness,
    model: model || null,
    sessionId: out.sessionId || null,
    verdict,
    text: out.text,
  };
}

/**
 * M3 Review Fix Loop: runs independent review, and on REQUEST_CHANGES runs up to
 * `maxFixRounds` (default 2) scoped fix rounds via the impl harness before re-reviewing.
 * Fails closed if unparseable or still REQUEST_CHANGES after maxFixRounds.
 */
export async function runReviewFixLoop({
  implHarness,
  implModel = null,
  reviewHarness,
  reviewModel = null,
  repoRoot,
  slug,
  runId,
  integrationBranch,
  baseRef = 'HEAD',
  maxFixRounds = 2,
  tasksDoc = null,
  implAdapterOverride = null,
  reviewAdapterOverride = null,
}) {
  let review = await invokeReviewSession({
    harness: reviewHarness,
    model: reviewModel,
    repoRoot,
    slug,
    runId,
    integrationBranch,
    baseRef,
    adapterOverride: reviewAdapterOverride,
  });

  if (review.verdict === 'APPROVE') {
    return { ok: true, rounds: 0, review };
  }

  const unionScope = [...new Set((tasksDoc?.tasks || []).flatMap((t) => t.scope || []))];

  for (let round = 1; round <= maxFixRounds; round += 1) {
    const fixTaskId = `review-fix-${round}`;
    const wt = createTaskWorktree(repoRoot, slug, runId || 'review', fixTaskId, { fromRef: integrationBranch, attempt: round });
    let intWtPath = null;
    try {
      const fixPrompt = [
        `Fix the issues raised by the independent review for change '${slug}' (round ${round}/${maxFixRounds}).`,
        `Allowed Scope (strictly enforced): ${unionScope.length ? unionScope.join(', ') : '(inherited)'}`,
        'Do NOT introduce new Spec ACs or modify proposal.md / specs/** / tasks.yaml.',
        'Commit your fix to the current branch in this worktree.',
        '',
        'Review feedback:',
        String(review.text || 'REQUEST_CHANGES').slice(0, 4000),
      ].join('\n');

      const logPath = path.join(sddRunDir(repoRoot, slug, runId || 'review'), `${fixTaskId}.log`);
      await invokeHarness({
        harness: implHarness,
        role: 'impl',
        model: implModel,
        prompt: fixPrompt,
        cwd: wt.worktreePath,
        logPath,
        adapterOverride: implAdapterOverride,
      });

      if (unionScope.length > 0) {
        const scopeCheck = checkWorktreeScope(wt.worktreePath, wt.baseSha, unionScope);
        if (!scopeCheck.ok) {
          return { ok: false, rounds: round, reason: `fix_scope_violation:${scopeCheck.violations.join(',')}`, review };
        }
      }

      // Merge fix commit into integrationBranch via a temporary integration worktree
      intWtPath = path.join(repoRoot, '.asdlc', 'worktrees', slug, `${runId || 'review'}-fix-int-${round}`);
      git(['worktree', 'add', intWtPath, integrationBranch], repoRoot, { allowFail: true });
      const merged = mergeTaskNoFf(intWtPath, wt.branch, fixTaskId);
      if (!merged.ok) {
        return { ok: false, rounds: round, reason: merged.conflict ? 'fix_merge_conflict' : 'fix_produced_no_changes', review };
      }
    } finally {
      if (intWtPath && fs.existsSync(intWtPath)) {
        git(['worktree', 'remove', '--force', intWtPath], repoRoot, { allowFail: true });
        fs.rmSync(intWtPath, { recursive: true, force: true });
      }
      removeTaskWorktree(repoRoot, wt.worktreePath, wt.branch);
    }

    review = await invokeReviewSession({
      harness: reviewHarness,
      model: reviewModel,
      repoRoot,
      slug,
      runId,
      integrationBranch,
      baseRef,
      adapterOverride: reviewAdapterOverride,
    });

    if (review.verdict === 'APPROVE') {
      return { ok: true, rounds: round, review };
    }
  }

  return { ok: false, rounds: maxFixRounds, reason: `review_not_converged_after_${maxFixRounds}_rounds`, review };
}
