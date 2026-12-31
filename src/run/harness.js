import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { sddRunDir, changeDir, resolveTasksYamlPath } from '../lib/paths.js';
import { git, lastCommitTouching, safeCommit } from '../lib/git.js';
import { fail, AsdlcError } from '../lib/errors.js';
import { loadPolicy, changeLockedPaths } from '../lib/policy.js';
import { spawnSupervised, formatShellCommand, DEFAULT_TASK_TIMEOUT_MS, DEFAULT_STALL_TIMEOUT_MS } from './process.js';
import { appendEvent, loadLedger, deriveState } from './ledger.js';
import { runTrustedTestInWorktree, resolveTrustedTestCommand, isWorktreeClean, getDirtyWorktreePaths } from './testing.js';
import { resolveTaskTestPlan } from './test-plan.js';
import { isTestFile } from '../lib/tdd.js';
import { createTaskWorktree, removeTaskWorktree, checkWorktreeScope, mergeTaskNoFf } from './worktree.js';
import { isScopeWithinEnvelope } from './tasks-schema.js';

const SAFE_MODEL_RE = /^[A-Za-z0-9._:/-]+$/;

// Conservative quota/rate-limit classifier for harness diagnostics. Applied to the
// concise extracted error summary (not the full transcript) to avoid matching test data.
const QUOTA_ERROR_RE = /(?:\bquota\b|insufficient[_\s-]*(?:quota|credits?|balance)|usage[_\s-]*limit(?:ed|s)?\b|rate[\s_-]*limit(?:ed|s)?\b|too\s+many\s+requests|status(?:Code)?["'\s:=]*429\b|billing|credit\s+balance|out\s+of\s+credits|exceeded\s+(?:your\s+)?(?:current\s+)?(?:quota|usage|limit)|配额|额度|余额|限流|超限)/i;

export function isQuotaErrorText(text = '') {
  return QUOTA_ERROR_RE.test(String(text || ''));
}

export function harnessQuotaPauseReason(err) {
  if (err?.code !== 'HARNESS_QUOTA_EXCEEDED') return null;
  const stage = err.stage || (err.role === 'review' ? 'review' : 'impl');
  return `harness_quota_exceeded:${stage}${err.harness ? `:${err.harness}` : ''}`;
}

const TRANSIENT_TRANSPORT_RE = /(?:provider\.transport|Timed out waiting for WebSocket|WebSocket[^\n]*(?:timeout|timed out|closed|error)|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|socket hang up|fetch failed|UND_ERR_|network\s+(?:error|timeout)|stream\s+(?:closed|reset))/i;

export function isTransientHarnessError(err) {
  if (!err) return false;
  if (err.code === 'HARNESS_STALLED') return true;
  if (err.code === 'HARNESS_FAILED' && err.transient) return true;
  return Boolean(err.transient);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Number.isFinite(ms) && ms >= 0 ? ms : 0));
}

function archiveHarnessLog(logPath, attempt) {
  if (!logPath || !fs.existsSync(logPath)) return;
  const archived = logPath.replace(/\.log$/i, `.attempt-${attempt}.log`);
  try {
    if (archived !== logPath) fs.renameSync(logPath, archived);
  } catch { /* best-effort log archive */ }
}

/**
 * Invoke a harness with bounded retries for transient stalls / transport failures.
 * Deterministic failures, quota errors, aborts, and hard timeouts are never retried here.
 */
export async function invokeHarnessWithTransientRetry({
  args,
  maxRetries = 3,
  retryDelayMs = 500,
  shouldRetry = isTransientHarnessError,
  onRetry = null,
  signal = null,
  invoker = invokeHarness,
}) {
  let retries = 0;
  let currentArgs = args;
  while (true) {
    try {
      return await invoker(currentArgs);
    } catch (err) {
      if (signal?.aborted || err?.code === 'ABORTED' || err?.code === 'HARNESS_QUOTA_EXCEEDED') throw err;
      if (!shouldRetry(err) || retries >= maxRetries) throw err;
      retries += 1;
      archiveHarnessLog(currentArgs.logPath, retries);
      currentArgs = { ...currentArgs, sessionId: null };
      if (typeof onRetry === 'function') {
        try { onRetry(retries, err); } catch { /* ignore progress callback errors */ }
      }
      if (retryDelayMs > 0) await sleep(retryDelayMs);
    }
  }
}

function extractHarnessErrorSummary(stderr = '', stdout = '') {
  const combined = `${stderr || ''}\n${stdout || ''}`.trim();
  if (!combined) return '';
  const lines = combined.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        const obj = JSON.parse(line);
        const errObj = obj?.error && typeof obj.error === 'object' ? obj.error : null;
        if (obj?.type === 'error' || errObj) {
          const code = errObj?.type || errObj?.code || errObj?.name || '';
          const data = errObj?.data && typeof errObj.data === 'object' ? errObj.data : null;
          const msg = errObj?.message || data?.message || obj?.message || '';
          const status = data?.statusCode || errObj?.statusCode || errObj?.status || '';
          if (msg) {
            const prefix = [code, status].filter(Boolean).join(' ');
            return redactSecrets(prefix ? `${prefix}: ${msg}` : msg).slice(0, 260);
          }
        }
      } catch { /* not valid JSON line */ }
    }
  }
  const nonStreamLines = lines.filter((l) => !/^\{"type":"(?:step_start|step_finish|tool_use|text)"/.test(l));
  const tail = (nonStreamLines.length > 0 ? nonStreamLines : lines).slice(-2).join(' | ');
  return redactSecrets(tail).slice(0, 260);
}

export function validateModelName(model) {
  if (model === null || model === undefined || model === '') return null;
  const s = String(model).trim();
  if (!SAFE_MODEL_RE.test(s)) {
    fail(`Invalid model identifier '${s}': contains disallowed characters`, {
      code: 'INVALID_MODEL',
      hint: 'Model names may only contain letters, digits, ., _, :, /, and -.',
    });
  }
  return s;
}

function redactSecrets(text) {
  return String(text ?? '')
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{10,})\b/g, 'ghp_***REDACTED***')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/g, 'sk-***REDACTED***')
    .replace(/\b(AKIA[0-9A-Z]{16})\b/g, 'AKIA***REDACTED***')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{10,}/gi, '$1***REDACTED***');
}

export function parseJsonOutput(stdout) {
  const trimmed = String(stdout ?? '').trim();
  if (!trimmed) return { text: '', sessionId: null, json: null };

  // Try single JSON object first
  try {
    const parsed = JSON.parse(trimmed);
    const nestedText = (parsed?.type === 'text' && typeof parsed?.part?.text === 'string')
      ? parsed.part.text
      : null;
    return {
      text: parsed.result || parsed.response || parsed.text || nestedText || trimmed,
      sessionId: parsed.session_id || parsed.sessionId || parsed.sessionID || parsed.conversation_id || parsed.conversationId || null,
      json: parsed,
    };
  } catch { /* try NDJSON / JSONL stream */ }

  let sessionId = null;
  let lastJson = null;
  const textParts = [];
  let parsedAny = false;

  for (const line of trimmed.split(/\r?\n/)) {
    const l = line.trim();
    if (!l.startsWith('{')) continue;
    try {
      const obj = JSON.parse(l);
      parsedAny = true;
      lastJson = obj;
      const sid = obj.session_id || obj.sessionId || obj.sessionID
        || obj.conversation_id || obj.conversationId
        || obj.part?.sessionID || obj.part?.sessionId;
      if (sid) sessionId = sid;
      if (obj.type === 'text' && obj.part && typeof obj.part.text === 'string') {
        textParts.push(obj.part.text);
      } else if (obj.part?.type === 'text' && typeof obj.part?.text === 'string') {
        textParts.push(obj.part.text);
      } else if (obj.result || obj.response || obj.text) {
        textParts.push(obj.result || obj.response || obj.text);
      }
    } catch { /* ignore non-JSON line */ }
  }

  if (parsedAny) {
    const nonEmptyParts = textParts
      .map((part) => String(part ?? ''))
      .filter((part) => part.trim().length > 0);
    const combinedText = nonEmptyParts.join('\n');
    // When the assistant's text itself is a JSON object (e.g. probe responses),
    // expose it as `json` so callers such as parseReviewVerdict/probe see it.
    let json = lastJson;
    for (const candidate of [combinedText, nonEmptyParts[nonEmptyParts.length - 1] || '']) {
      if (!candidate) continue;
      try {
        const parsedText = JSON.parse(candidate);
        if (parsedText && typeof parsedText === 'object') {
          json = parsedText;
          break;
        }
      } catch { /* not a pure JSON text response */ }
    }
    return {
      text: nonEmptyParts.length > 0 ? combinedText : trimmed,
      sessionId,
      json,
    };
  }

  return { text: trimmed, sessionId: null, json: null };
}

export const HARNESS_ADAPTERS = {
  agy: {
    id: 'agy',
    name: 'Antigravity CLI',
    command: 'agy',
    probeArgs: ['--version'],
    useStdin: true,
    supportsSessionResume: false,
    buildArgs({ model, role, allowAutoApprove = true }) {
      const args = ['--input-format', 'text', '--output-format', 'json'];
      if (role === 'review') {
        args.push('--new-project', '--mode', 'plan');
      } else if (allowAutoApprove) {
        args.push('--dangerously-skip-permissions');
      }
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
    supportsSessionResume: true,
    buildArgs({ model, role, allowAutoApprove = true, sessionId = null }) {
      const args = ['-p', '--output-format', 'json'];
      if (role !== 'review' && allowAutoApprove) {
        args.push('--dangerously-skip-permissions');
      }
      if (role !== 'review' && sessionId) {
        args.push('--resume', sessionId);
      }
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
    supportsSessionResume: false,
    buildArgs({ model, role, allowAutoApprove = true }) {
      if (role === 'review') return ['review', '-'];
      const args = ['exec'];
      if (allowAutoApprove) args.push('--full-auto');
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
    supportsSessionResume: true,
    buildArgs({ model, role, allowAutoApprove = true, sessionId = null }) {
      // Always use a private server (`--standalone`). Without it `opencode run` attaches
      // to the shared background service, so killing the CLI process on timeout/abort
      // leaves the agent session running and able to mutate the shared worktree later.
      const args = ['run', '--standalone'];
      if (role !== 'review' && allowAutoApprove) args.push('--auto');
      args.push('--format', 'json');
      if (role !== 'review' && sessionId) args.push('--session', sessionId);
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
export async function probeHarness(name, { timeoutMs = 5000, adapterOverride = null } = {}) {
  const adapter = adapterOverride || getHarnessAdapter(name);
  const useShell = process.platform === 'win32' && !path.isAbsolute(adapter.command) && adapter.command !== 'agy';
  const res = await spawnSupervised(adapter.command, adapter.probeArgs || ['--version'], {
    timeoutMs,
    shell: useShell,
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
export function probeHarnessSync(name, { timeoutMs = 5000, adapterOverride = null } = {}) {
  const adapter = adapterOverride || getHarnessAdapter(name);
  const useShell = process.platform === 'win32' && !path.isAbsolute(adapter.command) && adapter.command !== 'agy';
  const probeArgs = adapter.probeArgs || ['--version'];
  const cmd = useShell ? formatShellCommand(adapter.command, probeArgs) : adapter.command;
  const args = useShell ? [] : probeArgs;
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    shell: useShell,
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
 * M3/M4 deep harness contract probe (`asdlc doctor --probe-harness`):
 * non-interactive round-trip verification that the harness adapter can:
 *  1. respond to `--version` (installed & executable),
 *  2. accept a trivial prompt on stdin and return parseable JSON output,
 *  3. surface a session identifier via the adapter's output parser, and
 *  4. honor a short wall-clock timeout by being killed cleanly (HARNESS_TIMEOUT).
 * Never mutates the repo; fails closed on any contract violation.
 */
export async function probeHarnessRoundTrip(name, {
  timeoutMs = 20000,
  probeTimeoutMs = 1500,
  adapterOverride = null,
  env = {},
  cwd = null,
} = {}) {
  const adapter = adapterOverride || getHarnessAdapter(name);
  const version = await probeHarness(name, { adapterOverride });
  if (!version.ok) {
    return {
      ok: false,
      harness: adapter.id,
      command: adapter.command,
      version: null,
      jsonRoundTrip: false,
      sessionIdParsed: false,
      timeoutHandled: false,
      sessionId: null,
      error: version.error,
      stage: 'version',
    };
  }

  const result = {
    ok: false,
    harness: adapter.id,
    command: adapter.command,
    version: version.version,
    jsonRoundTrip: false,
    sessionIdParsed: false,
    timeoutHandled: false,
    timeoutCleanly: null,
    sessionId: null,
    error: null,
    stage: 'roundtrip',
  };

  // Round-trip JSON probe: a trivial deterministic prompt must round-trip through the
  // harness transport and be parsed back as JSON with the expected fields.
  const prompt = 'Echo contract probe: respond with exactly {"ok": true, "echo": "pong"} and no other text.';
  try {
    const out = await invokeHarness({
      harness: name,
      role: 'impl',
      prompt,
      cwd: cwd || process.cwd(),
      env,
      timeoutMs,
      allowAutoApprove: false,
      adapterOverride,
    });
    const parsed = out.json || {};
    result.jsonRoundTrip = parsed.ok === true && parsed.echo === 'pong';
    result.sessionIdParsed = out.sessionId !== undefined && out.sessionId !== null;
    result.sessionId = out.sessionId || null;
    result.durationMs = out.durationMs || null;
    if (!result.jsonRoundTrip) {
      result.error = `round-trip output did not parse to expected JSON (got: ${String(out.text || '').slice(0, 120)})`;
      return result;
    }
  } catch (err) {
    result.error = err?.message || String(err);
    return result;
  }

  // Timeout sub-probe: a deliberately short timeout must terminate the harness cleanly
  // (HARNESS_TIMEOUT). A fast harness may simply finish first — that is also acceptable.
  try {
    await invokeHarness({
      harness: name,
      role: 'impl',
      prompt,
      cwd: cwd || process.cwd(),
      env,
      timeoutMs: probeTimeoutMs,
      allowAutoApprove: false,
      adapterOverride,
    });
    result.timeoutHandled = true;
    result.timeoutCleanly = false; // completed within the window; timeout path not exercised
  } catch (err) {
    if (err?.code === 'HARNESS_TIMEOUT') {
      result.timeoutHandled = true;
      result.timeoutCleanly = true;
    } else {
      result.timeoutHandled = false;
      result.error = err?.message || String(err);
      return result;
    }
  }

  result.ok = result.jsonRoundTrip;
  return result;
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
  timeoutMs = DEFAULT_TASK_TIMEOUT_MS,
  idleTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
  heartbeat = null,
  signal = null,
  logPath = null,
  allowAutoApprove = true,
  sessionId = null,
  adapterOverride = null,
  onStdout = null,
  onStderr = null,
  onStreamEvent = null,
}) {
  const adapter = adapterOverride || getHarnessAdapter(harness);
  const safeModel = validateModelName(model);
  const args = adapter.buildArgs({ prompt, model: safeModel, role, allowAutoApprove, sessionId });
  const input = adapter.useStdin ? prompt : null;
  const useShell = process.platform === 'win32' && !path.isAbsolute(adapter.command) && adapter.command !== 'agy';

  if (logPath) {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const header = [
      `harness: ${adapter.id}`,
      `role: ${role}`,
      `model: ${safeModel || '(default)'}`,
      `startedAt: ${new Date().toISOString()}`,
      '--- LIVE OUTPUT ---',
    ].join('\n');
    fs.writeFileSync(logPath, `${header}\n`, 'utf8');
  }

  let streamEventBuf = '';
  const consumeStreamLines = (chunk, flush = false) => {
    if (typeof onStreamEvent !== 'function') return;
    streamEventBuf += String(chunk ?? '');
    if (flush && streamEventBuf.trim()) streamEventBuf += '\n';
    let nl;
    while ((nl = streamEventBuf.indexOf('\n')) >= 0) {
      const rawLine = streamEventBuf.slice(0, nl).trim();
      streamEventBuf = streamEventBuf.slice(nl + 1);
      if (!rawLine.startsWith('{')) continue;
      try {
        const obj = JSON.parse(rawLine);
        if (obj && typeof obj.type === 'string') onStreamEvent(obj);
      } catch { /* ignore non-JSON progress lines */ }
    }
    if (streamEventBuf.length > 1_000_000) streamEventBuf = '';
  };

  const res = await spawnSupervised(adapter.command, args, {
    cwd,
    env,
    timeoutMs,
    idleTimeoutMs,
    heartbeat,
    signal,
    input,
    shell: useShell,
    onStdout: (chunk) => {
      consumeStreamLines(chunk, false);
      if (logPath) {
        try { fs.appendFileSync(logPath, redactSecrets(chunk), 'utf8'); } catch { /* ignore */ }
      }
      if (onStdout) onStdout(chunk);
    },
    onStderr: (chunk) => {
      if (logPath) {
        try { fs.appendFileSync(logPath, `[stderr] ${redactSecrets(chunk)}`, 'utf8'); } catch { /* ignore */ }
      }
      if (onStderr) onStderr(chunk);
    },
  });
  consumeStreamLines('', true);

  const parsed = adapter.parseOutput ? adapter.parseOutput(res.stdout) : parseJsonOutput(res.stdout);

  if (logPath) {
    const summary = [
      '',
      '--- SUMMARY ---',
      `exitCode: ${res.exitCode}`,
      `timedOut: ${res.timedOut}`,
      `stalled: ${res.idleTimedOut}`,
      `aborted: ${res.aborted}`,
      `durationMs: ${res.durationMs}`,
      `sessionId: ${parsed.sessionId || 'none'}`,
    ].join('\n');
    try { fs.appendFileSync(logPath, `${summary}\n`, 'utf8'); } catch { /* ignore */ }
  }

  if (res.aborted) {
    fail(`Harness '${adapter.id}' aborted`, { code: 'ABORTED' });
  }
  const combinedOutput = `${res.stdout || ''}\n${res.stderr || ''}`;
  if (res.idleTimedOut) {
    const stage = role === 'review' ? 'review' : 'impl';
    const err = new AsdlcError(
      `Harness '${adapter.id}' stalled after ${idleTimeoutMs}ms without progress during ${stage} stage`,
      {
        code: 'HARNESS_STALLED',
        hint: logPath ? `Inspect diagnostic log at ${logPath}` : undefined,
      }
    );
    err.harness = adapter.id;
    err.role = role;
    err.stage = stage;
    err.stallTimeoutMs = idleTimeoutMs;
    err.transient = true;
    err.logPath = logPath || null;
    throw err;
  }
  if (res.timedOut) {
    fail(`Harness '${adapter.id}' timed out after ${timeoutMs}ms`, { code: 'HARNESS_TIMEOUT' });
  }
  if (res.exitCode !== 0) {
    const snippet = extractHarnessErrorSummary(res.stderr, res.stdout);
    if (isQuotaErrorText(snippet)) {
      const stage = role === 'review' ? 'review' : 'impl';
      const err = new AsdlcError(
        `Harness '${adapter.id}' reported a quota/rate-limit error during ${stage} stage${snippet ? `: ${snippet}` : ''}`,
        {
          code: 'HARNESS_QUOTA_EXCEEDED',
          hint: logPath ? `Inspect diagnostic log at ${logPath}` : undefined,
        }
      );
      err.stage = stage;
      err.role = role;
      err.harness = adapter.id;
      err.model = safeModel;
      err.detail = snippet;
      throw err;
    }
    const err = new AsdlcError(
      `Harness '${adapter.id}' exited with code ${res.exitCode}${snippet ? `: ${snippet}` : ''}`,
      {
        code: 'HARNESS_FAILED',
        hint: logPath ? `Inspect diagnostic log at ${logPath}` : undefined,
      }
    );
    err.harness = adapter.id;
    err.role = role;
    err.logPath = logPath || null;
    err.transient = TRANSIENT_TRANSPORT_RE.test(`${snippet}\n${combinedOutput}`);
    throw err;
  }

  return {
    harness: adapter.id,
    role,
    model: safeModel,
    sessionId: parsed.sessionId,
    text: parsed.text,
    json: parsed.json,
    durationMs: res.durationMs,
  };
}

const DIGEST_IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.sdd', '.asdlc', '.next', '.turbo']);

function extractTopLevelExports(filePath, content) {
  const ext = path.extname(filePath).toLowerCase();
  const names = [];
  const add = (n) => { if (n && !names.includes(n)) names.push(n); };
  if (['.js', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'].includes(ext)) {
    const re = /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm;
    let m;
    while ((m = re.exec(content)) && names.length < 8) add(m[1]);
  } else if (ext === '.py') {
    const re = /^(?:def|class)\s+([A-Za-z_]\w*)/gm;
    let m;
    while ((m = re.exec(content)) && names.length < 8) add(m[1]);
  } else if (ext === '.go') {
    const re = /^(?:func|type)\s+(?:\([^)]+\)\s+)?([A-Z]\w*)/gm;
    let m;
    while ((m = re.exec(content)) && names.length < 8) add(m[1]);
  }
  return names;
}

/**
 * Scan existing files under `task.scope` prefixes and return compact
 * repo-relative lines with top-level exported symbols. Helps the harness skip
 * dozens of blind glob/grep/read round-trips at task start.
 */
export function buildScopeContextDigest(worktreePath, scope = [], { maxFiles = 24, maxChars = 1800 } = {}) {
  if (!worktreePath || !Array.isArray(scope) || scope.length === 0) return [];
  if (!fs.existsSync(worktreePath)) return [];

  const seen = new Set();
  const files = [];
  const walkLimited = (dir) => {
    if (files.length >= maxFiles) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (files.length >= maxFiles) return;
      if (ent.isDirectory()) {
        if (DIGEST_IGNORE_DIRS.has(ent.name)) continue;
        walkLimited(path.join(dir, ent.name));
      } else if (ent.isFile()) {
        const full = path.join(dir, ent.name);
        const rel = path.relative(worktreePath, full).replace(/\\/g, '/');
        if (!seen.has(rel)) {
          seen.add(rel);
          files.push({ full, rel });
        }
      }
    }
  };

  for (const raw of scope) {
    if (files.length >= maxFiles) break;
    const pat = String(raw || '').replace(/\\/g, '/').trim();
    if (!pat) continue;
    const staticPrefix = pat.split(/[*?[{]/)[0].replace(/\/+$/, '');
    if (!staticPrefix) continue;
    const rootResolved = path.resolve(worktreePath);
    const abs = path.resolve(worktreePath, staticPrefix);
    const relFromRoot = path.relative(rootResolved, abs);
    if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) continue;
    if (!fs.existsSync(abs)) continue;
    try {
      const st = fs.statSync(abs);
      if (st.isFile()) {
        const rel = path.relative(worktreePath, abs).replace(/\\/g, '/');
        if (!seen.has(rel)) {
          seen.add(rel);
          files.push({ full: abs, rel });
        }
      } else if (st.isDirectory()) {
        walkLimited(abs);
      }
    } catch { /* ignore unreadable paths */ }
  }

  const lines = [];
  let chars = 0;
  for (const { full, rel } of files) {
    let exports = [];
    try {
      const st = fs.statSync(full);
      if (st.size <= 64 * 1024) {
        exports = extractTopLevelExports(rel, fs.readFileSync(full, 'utf8'));
      }
    } catch { /* ignore */ }
    const line = exports.length > 0 ? `${rel} (${exports.join(', ')})` : rel;
    if (chars + line.length + 2 > maxChars) break;
    lines.push(line);
    chars += line.length + 2;
  }
  return lines;
}

export function buildTaskPrompt({ slug, task, worktreePath, specSlice = [], dependencySummary = [], retryContext = null }) {
  const lines = [
    `You are executing task ${task.id} for OpenSpec change '${slug}' inside isolated worktree: ${worktreePath}.`,
    `Title: ${task.title}`,
    `Acceptance Criteria: ${(task.ac || []).join(', ')}`,
    `Allowed Scope (strictly enforced): ${(task.scope || []).join(', ')}`,
  ];

  const scopeDigest = buildScopeContextDigest(worktreePath, task.scope);
  if (scopeDigest.length > 0) {
    lines.push('', 'Existing Scope Context (files & exports):');
    for (const entry of scopeDigest) lines.push(`- ${entry}`);
  }

  if (specSlice.length > 0) {
    lines.push('', 'Locked Spec Slice:');
    for (const s of specSlice) lines.push(`- ${s}`);
  }
  if (dependencySummary.length > 0) {
    lines.push('', 'Completed Dependencies:');
    for (const d of dependencySummary) lines.push(`- ${d}`);
  }
  if (retryContext && retryContext.reason) {
    lines.push('', 'Previous attempt failed integration verification:');
    lines.push(`- reason: ${retryContext.reason}`);
    if (retryContext.exitCode !== null && retryContext.exitCode !== undefined) {
      lines.push(`- exit code: ${retryContext.exitCode}`);
    }
    if (retryContext.command) lines.push(`- command: ${retryContext.command}`);
    if (retryContext.report) lines.push(`- report: ${JSON.stringify(retryContext.report)}`);
    if (retryContext.outputTail) {
      lines.push('', 'Failure output (tail):', '```', String(retryContext.outputTail), '```');
    }
    lines.push('', 'Diagnose and fix the root cause from this failure output. Do NOT weaken/delete tests or edit locked spec files.');
  }

  lines.push(
    '',
    'Instructions:',
    `1. STRICTLY implement ONLY the Acceptance Criteria listed above (${(task.ac || []).join(', ') || 'for this task'}). Do NOT implement other tasks' ACs or create unrelated files.`,
    '2. Only modify or create files matching the Allowed Scope above that are directly required for this task.',
    '3. Follow TDD: commit ALL failing tests first in one RED commit — including adapting existing tests/fixtures affected by the behavior change — then commit implementation only in GREEN with zero test-file changes. Never create a test-file commit after GREEN; if existing tests need updates, move them into the RED commit (or reset and redo RED -> GREEN).',
    '4. Do NOT edit openspec/changes/*/proposal.md, specs/**, or tasks.yaml.',
    '5. Do NOT inspect .asdlc/ or .sdd/ directories (worktrees, run logs, tasks.yaml, or ledger).',
    '6. Work efficiently: all AC text you need is in the Locked Spec Slice above; do NOT read design.md or spec.md unless the slice is genuinely ambiguous. Read only files directly needed for this task\'s ACs/scope; batch independent reads/edits in the same step. Do NOT run `npm view`, `npm search`, or network version probes when packages are already declared or installed. Do NOT run coverage or full workspace suites during iteration — use targeted test files, then run the trusted unit suite once after implementation. Stop exploring once tests pass; keep your final response concise.'
  );
  return lines.join('\n');
}

/**
 * Create a `runChangeDag`-compatible executor backed by a CLI harness adapter.
 * Runs the trusted test command after harness execution and binds all M2 digests.
 */
export function createHarnessExecutor({
  harness,
  model = null,
  repoRoot,
  slug,
  runId = null,
  testCommandOverride = null,
  allowAutoApprove = null,
  requireRedCommit = null,
  reuseSession = false,
  adapterOverride = null,
  onProgress = null,
  heartbeatMs = 30000,
  stallTimeoutMs = null,
  transientRetries = null,
  transientRetryDelayMs = 500,
  mode = 'guided',
}) {
  let sharedImplSessionId = null;
  return async ({
    task,
    worktreePath,
    baseSha,
    baseRef = 'HEAD',
    runId: activeRunId,
    specSlice = [],
    dependencySummary = [],
    testSlotCapacity = 1,
    env,
    signal,
    timeoutMs: taskTimeoutMsArg = null,
    attempt = 1,
    retryContext = null,
  }) => {
    const effectiveRunId = activeRunId || runId || 'run';
    const pol = loadPolicy(repoRoot, { baseRef });
    const autoApprove = allowAutoApprove ?? (pol?.runner?.allow_auto_approve !== false);
    const attemptSuffix = Number(attempt) > 1 ? `-a${Number(attempt)}` : '';
    const logPath = path.join(sddRunDir(repoRoot, slug, effectiveRunId), `${task.id}${attemptSuffix}.log`);
    const prompt = buildTaskPrompt({ slug, task, worktreePath, specSlice, dependencySummary, retryContext });

    const emitProg = (ev) => {
      if (typeof onProgress === 'function') {
        try { onProgress(ev); } catch { /* ignore */ }
      }
    };

    emitProg({
      type: 'log_path',
      taskId: task.id,
      title: task.title || '',
      ac: task.ac || [],
      harness,
      model,
      logPath: path.relative(repoRoot, logPath),
    });

    const snapshotWorktreeFiles = () => {
      const snap = new Map();
      const skip = new Set(['.git', 'node_modules', '.asdlc', '.sdd']);
      const walk = (dir, prefix = '') => {
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const ent of entries) {
          if (skip.has(ent.name)) continue;
          const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            walk(full, rel);
          } else if (ent.isFile()) {
            try {
              const st = fs.statSync(full);
              snap.set(rel, { sig: `${st.size}:${Math.trunc(st.mtimeMs)}`, size: st.size });
            } catch { /* ignore */ }
          }
        }
      };
      walk(worktreePath);
      return snap;
    };

    const startedAt = Date.now();
    const requestedTimeoutMs = taskTimeoutMsArg ?? task.timeoutMs ?? (Number(pol?.runner?.task_timeout_ms) || DEFAULT_TASK_TIMEOUT_MS);
    const taskTimeoutMs = Number.isFinite(Number(requestedTimeoutMs)) && Number(requestedTimeoutMs) > 0
      ? Number(requestedTimeoutMs)
      : DEFAULT_TASK_TIMEOUT_MS;
    const configuredStall = stallTimeoutMs ?? task.stallTimeoutMs ?? pol?.runner?.stall_timeout_ms;
    const effectiveStallTimeoutMs = Number.isFinite(Number(configuredStall)) && Number(configuredStall) > 0
      ? Number(configuredStall)
      : DEFAULT_STALL_TIMEOUT_MS;
    // The harness budget is cumulative across the initial attempt, Red-heal, and
    // Green self-heal so a single task attempt can never silently outlive its timeout.
    // Deterministic test runs have their own per-run timeouts and do not consume it.
    let harnessBudgetRemainingMs = taskTimeoutMs;
    const policyTransientRetries = Number(pol?.runner?.transient_retries);
    const maxTransientRetries = Number.isInteger(transientRetries) && transientRetries >= 0
      ? transientRetries
      : (Number.isInteger(policyTransientRetries) && policyTransientRetries >= 0 ? policyTransientRetries : 3);
    const transientDelayMs = Number.isFinite(Number(transientRetryDelayMs)) && Number(transientRetryDelayMs) >= 0
      ? Number(transientRetryDelayMs)
      : 500;
    let lastActivityAt = startedAt;
    let lastIdleLogAt = startedAt;
    let prevSnap = snapshotWorktreeFiles();
    const monitor = setInterval(() => {
      const now = Date.now();
      const curSnap = snapshotWorktreeFiles();
      for (const [rel, info] of curSnap.entries()) {
        const prev = prevSnap.get(rel);
        if (!prev || prev.sig !== info.sig) {
          if (onProgress) {
            emitProg({
              type: 'file',
              taskId: task.id,
              action: prev ? 'updated' : 'created',
              file: rel,
              sizeKb: (info.size / 1024).toFixed(1),
            });
          }
          lastActivityAt = now;
        }
      }
      prevSnap = curSnap;
      const idleMs = now - lastActivityAt;
      if (onProgress && idleMs >= heartbeatMs && (now - lastIdleLogAt) >= heartbeatMs) {
        emitProg({
          type: 'idle',
          taskId: task.id,
          harness,
          idleSec: Math.round(idleMs / 1000),
          totalSec: Math.round((now - startedAt) / 1000),
        });
        lastIdleLogAt = now;
      }
    }, 2000);
    monitor?.unref?.();

    let out;
    const harnessStats = { steps: 0, tools: 0, stepMs: 0, testMs: 0, lastStepAt: 0 };
    const timedTrustedTest = async (args) => {
      const t0 = Date.now();
      try {
        return await runTrustedTestInWorktree(args);
      } finally {
        harnessStats.testMs += Date.now() - t0;
      }
    };
    const onStreamEvent = (obj) => {
      if (obj.type === 'step_start') {
        harnessStats.steps += 1;
        harnessStats.lastStepAt = Number(obj.timestamp) || Date.now();
        emitProg({
          type: 'harness_progress',
          taskId: task.id,
          kind: 'step_start',
          step: harnessStats.steps,
          harness,
        });
      } else if (obj.type === 'tool_use') {
        harnessStats.tools += 1;
        const tool = obj.part?.tool || obj.tool || 'tool';
        emitProg({
          type: 'harness_progress',
          taskId: task.id,
          kind: 'tool',
          step: harnessStats.steps,
          tool,
          harness,
        });
      } else if (obj.type === 'step_finish') {
        if (harnessStats.lastStepAt > 0) {
          harnessStats.stepMs += Math.max(0, (Number(obj.timestamp) || Date.now()) - harnessStats.lastStepAt);
          harnessStats.lastStepAt = 0;
        }
        emitProg({
          type: 'harness_progress',
          taskId: task.id,
          kind: 'step_finish',
          step: harnessStats.steps,
          reason: obj.part?.reason || obj.reason || null,
          tokens: obj.part?.tokens || null,
          harness,
        });
      }
    };
    const invokeWithinBudgetOnce = async (invokeArgs) => {
      if (harnessBudgetRemainingMs <= 0) {
        const err = new Error(`Task '${task.id}' harness budget exhausted after ${taskTimeoutMs}ms`);
        err.code = 'HARNESS_TIMEOUT';
        err.budgetExhausted = true;
        throw err;
      }
      const callStartedAt = Date.now();
      try {
        return await invokeHarness({
          ...invokeArgs,
          timeoutMs: harnessBudgetRemainingMs,
          onStreamEvent,
        });
      } catch (err) {
        if (err?.code === 'HARNESS_TIMEOUT') {
          err.budgetExhausted = true;
        }
        throw err;
      } finally {
        harnessBudgetRemainingMs = Math.max(0, harnessBudgetRemainingMs - (Date.now() - callStartedAt));
      }
    };
    const invokeWithinBudget = async (invokeArgs) => {
      let retries = 0;
      let currentArgs = invokeArgs;
      while (true) {
        try {
          return await invokeWithinBudgetOnce(currentArgs);
        } catch (err) {
          if (signal?.aborted || err?.code === 'ABORTED' || err?.code === 'HARNESS_QUOTA_EXCEEDED') throw err;
          if (!isTransientHarnessError(err) || retries >= maxTransientRetries) throw err;
          // A stalled/transport-failed attempt that consumed the budget should surface its
          // real stall reason instead of being overwritten by a synthetic budget timeout.
          if (harnessBudgetRemainingMs <= 0) throw err;
          retries += 1;
          archiveHarnessLog(currentArgs.logPath, retries);
          currentArgs = { ...currentArgs, sessionId: null };
          emitProg({
            type: 'harness_retry',
            taskId: task.id,
            attempt: retries,
            maxRetries: maxTransientRetries,
            code: err?.code || null,
            reason: err?.message || null,
            harness,
          });
          if (transientDelayMs > 0) await sleep(transientDelayMs);
        }
      }
    };
    const baseInvokeArgs = {
      harness,
      role: 'impl',
      model,
      prompt,
      cwd: worktreePath,
      env,
      signal,
      allowAutoApprove: autoApprove,
      adapterOverride,
      idleTimeoutMs: effectiveStallTimeoutMs,
      heartbeat: () => lastActivityAt,
      onStdout: () => { lastActivityAt = Date.now(); },
      onStderr: () => { lastActivityAt = Date.now(); },
    };
    try {
      const sidToUse = reuseSession ? sharedImplSessionId : null;
      try {
        out = await invokeWithinBudget({ ...baseInvokeArgs, logPath, sessionId: sidToUse });
      } catch (err) {
        // Retrying a stale resume session is useful, but retrying a hard timeout/quota/abort
        // only burns the wall-clock budget again. Preserve the first attempt's log file too.
        const canRetryFresh = Boolean(sidToUse)
          && !signal?.aborted
          && err?.code !== 'HARNESS_TIMEOUT'
          && err?.code !== 'HARNESS_STALLED'
          && err?.code !== 'HARNESS_QUOTA_EXCEEDED'
          && err?.code !== 'ABORTED';
        if (canRetryFresh) {
          sharedImplSessionId = null;
          const retryLogPath = logPath ? logPath.replace(/\.log$/, '.resume-retry.log') : null;
          out = await invokeWithinBudget({ ...baseInvokeArgs, logPath: retryLogPath, sessionId: null });
        } else {
          throw err;
        }
      }
      if (reuseSession && out?.sessionId) {
        sharedImplSessionId = out.sessionId;
      }
    } catch (err) {
      if (err?.code === 'HARNESS_STALLED') {
        return { blocked: true, reason: `stalled_${effectiveStallTimeoutMs}ms` };
      }
      if (err?.code === 'HARNESS_TIMEOUT' || err?.budgetExhausted) {
        return { blocked: true, reason: `timeout_${taskTimeoutMs}ms` };
      }
      throw err;
    } finally {
      if (monitor) clearInterval(monitor);
    }
    let taskSessionId = out?.sessionId || null;
    const adapterSupportsResume = Boolean((adapterOverride || getHarnessAdapter(harness)).supportsSessionResume);
    const buildPriorAttemptContext = (fromSha, toSha) => {
      if (adapterSupportsResume && taskSessionId) return '';
      const priorDiff = (git(['diff', '--no-ext-diff', '--unified=2', `${fromSha}..${toSha}`], worktreePath, { allowFail: true }) || '').trim();
      if (!priorDiff) return '';
      const context = priorDiff.length <= 6000
        ? priorDiff
        : `${priorDiff.slice(0, 3000)}\n... prior diff truncated ...\n${priorDiff.slice(-3000)}`;
      return context
        ? `Prior attempt changes (stateless harness context):\n\`\`\`diff\n${context}\n\`\`\``
        : '';
    };

    const revListRaw = git(['rev-list', '--reverse', `${baseSha}..HEAD`], worktreePath, { allowFail: true }) || '';
    const commits = revListRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    emitProg({
      type: 'harness_done',
      taskId: task.id,
      durationSec: ((Date.now() - startedAt) / 1000).toFixed(1),
      commitCount: commits.length,
    });
    const inPlaceIgnore = path.resolve(worktreePath) === path.resolve(repoRoot)
      ? [`openspec/changes/${slug}/`, '.sdd/', '.asdlc/']
      : [];
    let dirtyPaths = getDirtyWorktreePaths(worktreePath, { ignorePrefixes: inPlaceIgnore });
    if (dirtyPaths.length > 0 && mode === 'goal') {
      for (const dp of dirtyPaths) {
        git(['add', '--', dp], worktreePath, { allowFail: true });
      }
      const stagedDirty = (git(['diff', '--cached', '--name-only'], worktreePath, { allowFail: true }) || '').trim();
      if (stagedDirty) {
        git(['commit', '-m', `chore(${task.id}): commit remaining task changes`], worktreePath, { allowFail: true });
        const refreshed = (git(['rev-list', '--reverse', `${baseSha}..HEAD`], worktreePath, { allowFail: true }) || '')
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        commits.splice(0, commits.length, ...refreshed);
      }
      dirtyPaths = getDirtyWorktreePaths(worktreePath, { ignorePrefixes: inPlaceIgnore });
    }
    if (dirtyPaths.length > 0) {
      return { blocked: true, reason: 'dirty_worktree_before_test', dirtyPaths: dirtyPaths.slice(0, 10) };
    }

    if (commits.length === 0) {
      const baselineTestRun = await timedTrustedTest({
        repoRoot,
        worktreePath,
        baseRef,
        taskId: task.id,
        runId: effectiveRunId,
        testSlotCapacity,
        signal,
        commandOverride: testCommandOverride,
        requireClean: true,
        ignorePrefixes: inPlaceIgnore,
      });
      if (baselineTestRun?.report?.passed) {
        return {
          redCommit: null,
          greenCommit: baseSha,
          alreadySatisfied: true,
          redReport: null,
          reportDigest: baselineTestRun.report.reportDigest,
          redReportDigest: null,
          greenReportDigest: baselineTestRun.report.reportDigest,
          testCmdHash: baselineTestRun.commandHash,
          testFileTreeHash: baselineTestRun.testFileTreeHash,
          sessionId: out.sessionId,
          harnessStats: { ...harnessStats, elapsedMs: Date.now() - startedAt },
        };
      }
      return { blocked: true, reason: 'harness_produced_no_commits' };
    }

    let greenCommit = commits[commits.length - 1];
    let redCommit = commits.length >= 2 ? commits[0] : null;
    const mustHaveRed = requireRedCommit ?? Boolean(pol?.runner?.require_red_commit);
    if (mustHaveRed && !redCommit) {
      return { blocked: true, reason: 'missing_red_commit (policy runner.require_red_commit=true requires separate Red and Green commits)' };
    }
    const taskScopeTestFiles = Array.isArray(task.files)
      ? task.files.filter((f) => isTestFile(f) && fs.existsSync(path.join(worktreePath, f)))
      : [];
    const committedTestFiles = (git(['diff', '--name-only', `${baseSha}..${greenCommit}`], worktreePath, { allowFail: true }) || '')
      .split(/\r?\n/)
      .map((f) => f.trim().replace(/\\/g, '/'))
      .filter((f) => f && isTestFile(f) && fs.existsSync(path.join(worktreePath, f)));
    const scopedTestFiles = [...new Set(taskScopeTestFiles.length > 0 ? taskScopeTestFiles : committedTestFiles)];
    const trustedCommandAtGreen = (() => {
      try {
        return resolveTrustedTestCommand(repoRoot, { baseRef, worktreePath });
      } catch {
        return null;
      }
    })();
    const planForTree = () => resolveTaskTestPlan({
      repoRoot,
      worktreePath,
      baseRef,
      policy: pol,
      changedTestFiles: scopedTestFiles,
      commandOverride: testCommandOverride,
      trustedCommandInfo: trustedCommandAtGreen,
    });
    const stepsForPlan = (plan) => plan.steps.map((s) => ({ ...s, source: plan.source }));

    let redReportDigest = null;
    let redInvalidReason = null;

    const verifyRedCommit = async (rCommit, gCommit) => {
      const currentHeadRef = git(['rev-parse', '--abbrev-ref', 'HEAD'], worktreePath, { allowFail: true }) || '';
      const returnRef = (currentHeadRef && currentHeadRef !== 'HEAD') ? currentHeadRef : gCommit;
      try {
        const coOut = git(['checkout', '-q', '--detach', rCommit], worktreePath, { allowFail: true });
        if (coOut === null) {
          return { blocked: true, reason: `red_worktree_checkout_failed:${rCommit}` };
        }
        const redPlan = planForTree();
        const redRun = await timedTrustedTest({
          repoRoot,
          worktreePath,
          baseRef,
          taskId: `${task.id}-red`,
          runId: effectiveRunId,
          testSlotCapacity,
          signal,
          steps: stepsForPlan(redPlan),
          allowUnstructured: redPlan.allowUnstructured,
          requireClean: true,
          ignorePrefixes: inPlaceIgnore,
        });
        const bootstrapManifests = ['package.json', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'go.mod', 'Cargo.toml', 'pyproject.toml'];
        const isGreenfieldBootstrapRed = redRun.source === 'greenfield:allowlisted'
          && bootstrapManifests.some((m) => !fs.existsSync(path.join(worktreePath, m)) && git(['cat-file', '-e', `${gCommit}:${m}`], worktreePath, { allowFail: true }) !== null);
        if (!redRun.report.isValidRed && !isGreenfieldBootstrapRed) {
          const detail = `${redRun.stdout || ''}\n${redRun.stderr || ''}`.trim().slice(-1200);
          let reasonKind;
          if (redPlan.coverageMismatch) reasonKind = 'runner_scope_mismatch';
          else if (redRun.report.passed) reasonKind = 'tests_passed';
          else reasonKind = redRun.report.errorKind || 'unstructured_failure';
          const mismatchDetail = redPlan.coverageMismatch
            ? `\n[trusted runner scope '${redPlan.coverageMismatch.policyScope}' does not cover changed test file(s): ${redPlan.coverageMismatch.files.join(', ')}]`
            : '';
          return {
            ok: false,
            reason: `invalid_red_report:${reasonKind}`,
            detail: `${detail}${mismatchDetail}`,
          };
        }
        return { ok: true, digest: redRun.report.isValidRed ? redRun.report.reportDigest : null };
      } finally {
        git(['checkout', '-q', returnRef], worktreePath, { allowFail: true });
      }
    };

    if (redCommit) {
      const redCheck = await verifyRedCommit(redCommit, greenCommit);
      if (redCheck.blocked) {
        return { blocked: true, reason: redCheck.reason };
      }
      if (!redCheck.ok) {
        redInvalidReason = redCheck.reason;
        if (mode === 'goal' && !signal?.aborted) {
          try {
            const priorRedContext = buildPriorAttemptContext(baseSha, greenCommit);
            git(['reset', '--hard', baseSha], worktreePath, { allowFail: true });
            const redHealOut = await invokeWithinBudget({
              harness,
              role: 'impl',
              model,
              prompt: [
                prompt,
                priorRedContext,
                '',
                `CRITICAL TDD CORRECTION (${redCheck.reason}):`,
                'Your previous attempt failed TDD Red-phase verification.',
                redCheck.reason === 'invalid_red_report:tests_passed'
                  ? 'The trusted test command PASSED at the RED commit. Either the tests do not assert the new behavior yet, or the project test runner did not execute the changed test files.'
                  : '',
                redCheck.reason === 'invalid_red_report:runner_scope_mismatch'
                  ? 'The project trusted runner scope does not cover the changed test files. Ensure the changed tests live in a discoverable workspace/module (with its manifest/test script) or ask the project to configure test.task_runner.'
                  : '',
                redCheck.detail ? `Red test output:\n\`\`\`\n${redCheck.detail}\n\`\`\`` : '',
                'You MUST produce two commits in order (no third test commit after green):',
                '1) Red commit: add/update ALL tests that fail against unimplemented/buggy behavior, including existing tests/fixtures whose expectations change; they must compile cleanly and genuinely FAIL with assertion error(s).',
                '2) Green commit: implement the fix/feature without modifying any test files, verify all tests pass, and commit.',
              ].filter(Boolean).join('\n'),
              cwd: worktreePath,
              env,
              logPath: logPath ? logPath.replace(/\.log$/, '.red-heal.log') : null,
              signal,
              idleTimeoutMs: effectiveStallTimeoutMs,
              sessionId: adapterSupportsResume ? taskSessionId : null,
              adapterOverride,
            });
            taskSessionId = redHealOut?.sessionId || taskSessionId;
            const healedCommits = (git(['rev-list', '--reverse', `${baseSha}..HEAD`], worktreePath, { allowFail: true }) || '')
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean);
            if (healedCommits.length >= 2) {
              greenCommit = healedCommits[healedCommits.length - 1];
              redCommit = healedCommits[0];
              const recheck = await verifyRedCommit(redCommit, greenCommit);
              if (recheck.blocked) return { blocked: true, reason: recheck.reason };
              if (recheck.ok) {
                redInvalidReason = null;
                redReportDigest = recheck.digest;
              } else {
                redInvalidReason = recheck.reason;
              }
            }
          } catch (redHealErr) {
            if (redHealErr?.code === 'HARNESS_QUOTA_EXCEEDED' || redHealErr?.code === 'ABORTED') throw redHealErr;
            if (redHealErr?.code === 'HARNESS_STALLED') {
              return { blocked: true, reason: `stalled_${effectiveStallTimeoutMs}ms` };
            }
            if (redHealErr?.code === 'HARNESS_TIMEOUT' || redHealErr?.budgetExhausted) {
              return { blocked: true, reason: `timeout_${taskTimeoutMs}ms` };
            }
            /* fall through to strict block */
          }
        }
        if (redInvalidReason) {
          return { blocked: true, reason: redInvalidReason };
        }
      } else {
        redReportDigest = redCheck.digest;
      }
    }

    // M2: Runner executes the trusted test plan on a clean committed tree and binds digests
    const runGreenTrusted = async (taskIdSuffix) => {
      const plan = planForTree();
      return await timedTrustedTest({
        repoRoot,
        worktreePath,
        baseRef,
        taskId: taskIdSuffix,
        runId: effectiveRunId,
        testSlotCapacity,
        signal,
        steps: stepsForPlan(plan),
        allowUnstructured: plan.allowUnstructured,
        requireClean: true,
        ignorePrefixes: inPlaceIgnore,
      });
    };
    let testRun = await runGreenTrusted(task.id);

    if (!testRun.report.passed && (testRun.report.errorKind === 'assertion' || testRun.exitCode === 1) && !signal?.aborted) {
      // Absorb transient performance/timing jitter before spending an LLM self-heal round
      testRun = await runGreenTrusted(`${task.id}-retry`);
    }

    const maxTaskHealRounds = mode === 'goal' ? 2 : 0;
    for (let healRound = 1; healRound <= maxTaskHealRounds && !testRun.report.passed && !signal?.aborted; healRound += 1) {
      // Recursive Self-Improve: resume same session when supported; otherwise inject prior diff summary
      const failTail = `${testRun.stdout || ''}\n${testRun.stderr || ''}`.trim().slice(-2500);
      const priorContext = buildPriorAttemptContext(baseSha, greenCommit);
      try {
        const healOut = await invokeWithinBudget({
          harness,
          role: 'impl',
          model,
          prompt: [
            `Task ${task.id} (${task.title}) failed trusted verification (heal round ${healRound}/${maxTaskHealRounds}): ${testRun.command}`,
            priorContext,
            '',
            'Failing test output:',
            '```',
            failTail || `exit code ${testRun.exitCode}`,
            '```',
            '',
            'Fix the root cause in the implementation (do NOT weaken tests or edit openspec/ files), run tests to confirm, and commit your fix.',
          ].filter(Boolean).join('\n'),
          cwd: worktreePath,
          env,
          logPath: logPath ? logPath.replace(/\.log$/, `.heal-${healRound}.log`) : null,
          signal,
          idleTimeoutMs: effectiveStallTimeoutMs,
          sessionId: adapterSupportsResume ? taskSessionId : null,
          adapterOverride,
        });
        taskSessionId = healOut?.sessionId || taskSessionId;
        const dirtyHeal = (git(['status', '--porcelain'], worktreePath, { allowFail: true }) || '').trim();
        if (dirtyHeal) {
          git(['add', '-u'], worktreePath, { allowFail: true });
          git(['commit', '-m', `fix(${task.id}): self-heal trusted test failure (round ${healRound})`], worktreePath, { allowFail: true });
        }
        greenCommit = git(['rev-parse', 'HEAD'], worktreePath, { allowFail: true })?.trim() || greenCommit;
        testRun = await runGreenTrusted(`${task.id}-healed-${healRound}`);
      } catch (healErr) {
        if (healErr?.code === 'HARNESS_QUOTA_EXCEEDED' || healErr?.code === 'ABORTED') throw healErr;
        if (healErr?.code === 'HARNESS_STALLED') {
          return { blocked: true, reason: `stalled_${effectiveStallTimeoutMs}ms` };
        }
        if (healErr?.code === 'HARNESS_TIMEOUT' || healErr?.budgetExhausted) {
          return { blocked: true, reason: `timeout_${taskTimeoutMs}ms` };
        }
        if (logPath) {
          try { fs.appendFileSync(logPath, `\n[self-heal round ${healRound} error] ${healErr?.message || healErr}\n`, 'utf8'); } catch { /* ignore */ }
        }
        break;
      }
    }

    if (!testRun.report.passed) {
      const kind = testRun.report.errorKind || `exit_${testRun.exitCode}`;
      const hint = kind === 'missing_structured_report'
        ? ' (configure test.runner to emit TAP/JUnit/JSON/node:test spec output)'
        : '';
      return {
        blocked: true,
        reason: `trusted_test_failed:${kind}${hint}`,
      };
    }

    return {
      redCommit,
      redReportDigest,
      greenCommit,
      reportDigest: testRun.report.reportDigest,
      testCmdHash: testRun.commandHash,
      testFileTreeHash: testRun.testFileTreeHash,
      sessionId: out.sessionId,
      harnessStats: { ...harnessStats, elapsedMs: Date.now() - startedAt },
    };
  };
}

/**
 * Parse review verdict strictly: accepts explicit `json.verdict` or an anchored
 * standalone line (`verdict: APPROVE` / `APPROVE`). Rejects zero or conflicting matches.
 */
export function parseReviewVerdict(out) {
  if (out?.json?.verdict !== undefined && out.json.verdict !== null) {
    const v = String(out.json.verdict).toUpperCase().trim();
    return (v === 'APPROVE' || v === 'REQUEST_CHANGES') ? v : null;
  }

  const found = new Set();
  const add = (v) => {
    const norm = String(v ?? '').toUpperCase().trim();
    if (norm === 'APPROVE' || norm === 'REQUEST_CHANGES') found.add(norm);
  };
  for (const rawLine of String(out?.text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^```/i.test(line)) continue;
    const cleaned = line.replace(/^[`*_]+|[`*_]+$/g, '').trim();
    const m = cleaned.match(/^(?:verdict\s*:\s*)?(APPROVE|REQUEST_CHANGES)$/i);
    if (m) {
      add(m[1]);
      continue;
    }
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && parsed.verdict !== undefined) {
          add(parsed.verdict);
        }
      } catch { /* ignore non-JSON prose lines */ }
    }
  }
  return found.size === 1 ? [...found][0] : null;
}

function readChangeSpecSha(repoRoot, slug, baseRef) {
  const metaPath = path.join(changeDir(repoRoot, slug), '.openspec.yaml');
  if (fs.existsSync(metaPath)) {
    const m = fs.readFileSync(metaPath, 'utf8').match(/^\s*specSha:\s*['"]?([^\s'"]+)['"]?\s*$/m);
    if (m) return m[1];
  }
  return lastCommitTouching(repoRoot, baseRef, changeLockedPaths(slug)) || null;
}

function readPlanHash(repoRoot, slug, existingState) {
  if (existingState?.planHash) return existingState.planHash;
  const p = resolveTasksYamlPath(repoRoot, slug);
  if (fs.existsSync(p)) {
    return `sha256:${crypto.createHash('sha256').update(fs.readFileSync(p, 'utf8'), 'utf8').digest('hex')}`;
  }
  return null;
}

/**
 * Run an isolated, read-only independent review session (`Player != Referee`) in a
 * temporary worktree checked out to `integrationBranch`, and record the bound credential.
 */
export const REVIEW_VERDICT_SCHEMA = Object.freeze({
  type: 'object',
  required: ['verdict'],
  additionalProperties: false,
  properties: {
    verdict: { type: 'string', enum: ['APPROVE', 'REQUEST_CHANGES'] },
  },
});

export function buildReviewVerdictRepairPrompt(rawReviewText = '') {
  const snippet = String(rawReviewText ?? '').slice(-12000);
  return [
    'Your previous code review output did not match the required final verdict schema.',
    'Do NOT re-review the repo and do NOT invoke any tools.',
    `Based strictly on the review text below, output ONLY a single raw JSON line matching schema ${JSON.stringify(REVIEW_VERDICT_SCHEMA)}:`,
    '{"verdict":"APPROVE"} or {"verdict":"REQUEST_CHANGES"}',
    'No markdown fences, no backticks, no extra prose.',
    '',
    'Previous review output:',
    snippet,
  ].join('\n');
}

export const REVIEW_PREVIEW_EXCLUDES = [
  ':(exclude)package-lock.json',
  ':(exclude)pnpm-lock.yaml',
  ':(exclude)yarn.lock',
  ':(exclude)openspec/changes/*/risk-history.jsonl',
  ':(exclude)openspec/changes/*/risk-assessment.yaml',
  ':(exclude)openspec/changes/*/intake/**',
  ':(exclude)openspec/changes/*/explore.md',
  ':(exclude)openspec/changes/*/clarifications.md',
];

export async function invokeReviewSession({
  harness,
  model = null,
  repoRoot,
  slug,
  runId,
  integrationBranch,
  baseRef = 'HEAD',
  timeoutMs = DEFAULT_TASK_TIMEOUT_MS,
  idleTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
  signal = null,
  adapterOverride = null,
  retryOnUnparseable = true,
}) {
  const REVIEW_INLINE_DIFF_MAX_CHARS = 120000;
  const headSha = (git(['rev-parse', integrationBranch], repoRoot, { allowFail: true }) || '').trim();
  // Review the change introduced by the integration branch relative to its merge-base,
  // not files added/changed on the base branch after the branch was cut.
  const diffText = git(['diff', `${baseRef}...${integrationBranch}`], repoRoot, { allowFail: true }) || '';
  const diffDigest = `sha256:${crypto.createHash('sha256').update(diffText, 'utf8').digest('hex')}`;

  const existing = deriveState(loadLedger(repoRoot, slug));
  if (existing.review && existing.review.headSha === headSha && existing.review.diffDigest === diffDigest) {
    return { skipped: true, ...existing.review };
  }

  const specSha = readChangeSpecSha(repoRoot, slug, baseRef);
  const planHash = readPlanHash(repoRoot, slug, existing);
  const diffStat = git(['diff', '--stat', `${baseRef}...${integrationBranch}`], repoRoot, { allowFail: true }) || '';
  const previewDiff = git([
    'diff',
    `${baseRef}...${integrationBranch}`,
    '--',
    '.',
    ...REVIEW_PREVIEW_EXCLUDES,
  ], repoRoot, { allowFail: true }) || diffText;
  const inlineDiff = previewDiff.length > REVIEW_INLINE_DIFF_MAX_CHARS
    ? previewDiff.slice(0, REVIEW_INLINE_DIFF_MAX_CHARS)
    : previewDiff;
  const truncated = previewDiff.length > REVIEW_INLINE_DIFF_MAX_CHARS;

  const logPath = path.join(sddRunDir(repoRoot, slug, runId || 'review'), 'independent-review.log');
  const reviewRef = (integrationBranch === 'HEAD' && headSha) ? headSha : integrationBranch;
  const reviewWtPath = path.join(os.tmpdir(), `asdlc-rev-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`);
  let out;
  try {
    const wtRes = spawnSync('git', ['worktree', 'add', '--detach', reviewWtPath, reviewRef], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    if (wtRes.status !== 0 || !fs.existsSync(reviewWtPath)) {
      const detail = String(wtRes.stderr || wtRes.stdout || '').trim();
      fail(`Failed to create isolated review worktree for '${reviewRef}'${detail ? `: ${detail}` : ''}`, {
        code: 'REVIEW_WORKTREE_FAILED',
      });
    }
    const fullDiffFilePath = '.asdlc-review.diff';
    fs.writeFileSync(path.join(reviewWtPath, fullDiffFilePath), diffText, 'utf8');

    const prompt = [
      `You are an independent code reviewer (Player != Referee) for change '${slug}'.`,
      `Review the change for spec conformance, correctness, security, and test fidelity.`,
      `Only report defects introduced by this diff and within the change's scope. Do NOT report pre-existing repo-level or out-of-scope infra/CI wiring gaps (e.g., .github/workflows/*, build configs) as blocking/actionable findings or request edits to them; note them briefly as non-blocking pre-existing tech debt if truly relevant.`,
      `You are in a read-only environment with NO shell/command execution permissions. Do NOT invoke Bash or any shell/command tool — base your review strictly on the diff below and read-only file reads in this worktree.`,
      `The complete diff is also available at ${fullDiffFilePath} (read it in chunks if needed).`,
      `Output schema for the final line (plain text, NO backticks/markdown): ${JSON.stringify(REVIEW_VERDICT_SCHEMA)}`,
      `End your response with exactly one standalone line: {"verdict":"APPROVE"} or {"verdict":"REQUEST_CHANGES"}`,
      '',
      'Changed files (diff --stat):',
      '```',
      diffStat,
      '```',
      '',
      truncated
        ? `Inline diff preview (truncated to ${REVIEW_INLINE_DIFF_MAX_CHARS} of ${previewDiff.length} chars; lockfiles & noisy change metadata excluded — read ${fullDiffFilePath} for the full diff):`
        : 'Diff (lockfiles & noisy change metadata excluded from inline preview; full diff at ' + fullDiffFilePath + '):',
      '```diff',
      inlineDiff,
      '```',
    ].join('\n');

    out = await invokeHarness({
      harness,
      role: 'review',
      model,
      prompt,
      cwd: reviewWtPath,
      timeoutMs,
      idleTimeoutMs,
      signal,
      logPath,
      allowAutoApprove: false,
      adapterOverride,
    });
  } finally {
    removeTaskWorktree(repoRoot, reviewWtPath);
  }

  let verdict = parseReviewVerdict(out);
  if (!verdict && retryOnUnparseable && !signal?.aborted) {
    const repairLogPath = path.join(sddRunDir(repoRoot, slug, runId || 'review'), 'independent-review-verdict-repair.log');
    try {
      const repairOut = await invokeHarness({
        harness,
        role: 'review',
        model,
        prompt: buildReviewVerdictRepairPrompt(out?.text || ''),
        cwd: repoRoot,
        timeoutMs: Math.min(timeoutMs, 120000),
        idleTimeoutMs: Math.min(idleTimeoutMs, 120000),
        signal,
        logPath: repairLogPath,
        allowAutoApprove: false,
        adapterOverride,
      });
      verdict = parseReviewVerdict(repairOut);
    } catch { /* fall through to REVIEW_UNPARSEABLE fail-closed */ }
  }
  if (!verdict) {
    fail(`Independent review harness '${harness}' returned unparseable or conflicting verdict`, {
      code: 'REVIEW_UNPARSEABLE',
      hint: `Inspect diagnostic log at ${logPath}`,
    });
  }

  appendEvent(repoRoot, slug, {
    runId: runId || 'review',
    type: 'review.recorded',
    payload: {
      headSha,
      specSha,
      planHash,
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
    specSha,
    planHash,
    diffDigest,
    harness,
    model: model || null,
    sessionId: out.sessionId || null,
    verdict,
    text: out.text,
  };
}

function deriveFixScope(reviewText, tasksDoc) {
  const tasks = tasksDoc?.tasks || [];
  const unionScope = [...new Set(tasks.flatMap((t) => t.scope || []))];
  const flaggedPaths = String(reviewText ?? '').match(/\b(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\b/g) || [];
  if (flaggedPaths.length === 0) return unionScope;

  const matchedScopes = new Set();
  for (const t of tasks) {
    for (const fp of flaggedPaths) {
      if (isScopeWithinEnvelope(fp, t.scope || [])) {
        for (const s of t.scope || []) matchedScopes.add(s);
      }
    }
  }
  return matchedScopes.size > 0 ? [...matchedScopes] : unionScope;
}

/**
 * M3 Review Fix Loop: runs independent review, and on REQUEST_CHANGES runs up to
 * `maxFixRounds` (default 2) scoped fix rounds via the impl harness, runs trusted
 * tests before merging, records events, and re-reviews.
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
  testCommandOverride = null,
  signal = null,
  inPlace = false,
  implAdapterOverride = null,
  reviewAdapterOverride = null,
  onProgress = null,
}) {
  const notify = (ev) => {
    if (typeof onProgress !== 'function') return;
    try { onProgress(ev); } catch { /* ignore UI progress errors */ }
  };
  let review = await invokeReviewSession({
    harness: reviewHarness,
    model: reviewModel,
    repoRoot,
    slug,
    runId,
    integrationBranch,
    baseRef,
    signal,
    adapterOverride: reviewAdapterOverride,
  });
  notify({
    type: 'review_done',
    afterFixRound: 0,
    verdict: review.verdict,
    harness: reviewHarness,
    model: reviewModel,
    skipped: Boolean(review.skipped),
  });

  if (review.verdict === 'APPROVE') {
    return { ok: true, rounds: 0, review };
  }

  for (let round = 1; round <= maxFixRounds; round += 1) {
    if (signal?.aborted) {
      fail('Aborted during review fix loop', { code: 'ABORTED' });
    }
    const fixTaskId = `review-fix-${round}`;
    const fixScope = deriveFixScope(review.text, tasksDoc);
    const fixBranch = `asdlc/task/${slug}/${runId || 'review'}/${fixTaskId}`;
    let wt;
    let intWtPath = null;
    let roundSucceeded = false;
    let fixFailureReason = 'failed';
    let preservedBranch = null;
    let caughtError = null;
    if (inPlace) {
      const baseSha = (git(['rev-parse', integrationBranch], repoRoot, { allowFail: true }) || '').trim()
        || (git(['rev-parse', 'HEAD'], repoRoot, { allowFail: true }) || '').trim();
      git(['checkout', '-B', fixBranch, baseSha], repoRoot);
      wt = { worktreePath: repoRoot, branch: fixBranch, baseSha, inPlace: true };
    } else {
      wt = createTaskWorktree(repoRoot, slug, runId || 'review', fixTaskId, { fromRef: integrationBranch, attempt: round });
    }
    const inPlaceIgnore = wt.inPlace ? [`openspec/changes/${slug}/`, '.sdd/', '.asdlc/'] : [];
    try {
      appendEvent(repoRoot, slug, {
        runId: runId || 'review',
        type: 'plan.evolved',
        taskId: fixTaskId,
        payload: { reason: 'review_fix_round', round, scope: fixScope },
      });

      const fixPrompt = [
        `Fix the issues raised by the independent review for change '${slug}' (round ${round}/${maxFixRounds}).`,
        `Allowed Scope (strictly enforced): ${fixScope.length ? fixScope.join(', ') : '(inherited)'}`,
        'Do NOT introduce new Spec ACs or modify proposal.md / specs/** / tasks.yaml.',
        'Commit your fix to the current branch in this worktree.',
        '',
        'Review feedback:',
        String(review.text || 'REQUEST_CHANGES'),
      ].join('\n');

      const logPath = path.join(sddRunDir(repoRoot, slug, runId || 'review'), `${fixTaskId}.log`);
      notify({
        type: 'review_fix_start',
        round,
        maxRounds: maxFixRounds,
        harness: implHarness,
        model: implModel,
        logPath: path.relative(repoRoot, logPath),
      });
      await invokeHarness({
        harness: implHarness,
        role: 'impl',
        model: implModel,
        prompt: fixPrompt,
        cwd: wt.worktreePath,
        signal,
        logPath,
        adapterOverride: implAdapterOverride,
      });

      if (fixScope.length > 0) {
        const scopeCheck = checkWorktreeScope(wt.worktreePath, wt.baseSha, fixScope, { ignorePrefixes: inPlaceIgnore });
        if (!scopeCheck.ok) {
          fixFailureReason = `scope violation: ${scopeCheck.violations.slice(0, 5).join(', ')}`;
          return { ok: false, rounds: round, reason: `fix_scope_violation:${scopeCheck.violations.slice(0, 5).join(',')}`, review };
        }
      }

      const fixDirtyPaths = getDirtyWorktreePaths(wt.worktreePath, { ignorePrefixes: inPlaceIgnore });
      if (fixDirtyPaths.length > 0) {
        fixFailureReason = 'dirty worktree before trusted test';
        return { ok: false, rounds: round, reason: 'fix_dirty_worktree_before_test', dirtyPaths: fixDirtyPaths.slice(0, 10), review };
      }

      const fixChangedTests = (git(['diff', '--name-only', '--no-renames', `${baseRef}...HEAD`], wt.worktreePath, { allowFail: true }) || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((f) => f && isTestFile(f));
      const fixTestPlan = !testCommandOverride && fixChangedTests.length > 0
        ? resolveTaskTestPlan({
            repoRoot,
            worktreePath: wt.worktreePath,
            baseRef,
            changedTestFiles: fixChangedTests,
          })
        : null;
      const testRun = await runTrustedTestInWorktree({
        repoRoot,
        worktreePath: wt.worktreePath,
        baseRef,
        taskId: fixTaskId,
        runId: runId || 'review',
        signal,
        commandOverride: testCommandOverride,
        requireClean: true,
        ignorePrefixes: inPlaceIgnore,
        steps: fixTestPlan?.steps || null,
        allowUnstructured: fixTestPlan?.allowUnstructured ?? null,
      });
      if (!testRun.report.passed) {
        fixFailureReason = `trusted test failed: exit_${testRun.exitCode}`;
        return { ok: false, rounds: round, reason: `fix_test_failed:exit_${testRun.exitCode}`, review };
      }

      let mergeTargetPath;
      if (wt.inPlace) {
        git(['checkout', '-q', integrationBranch], repoRoot);
        mergeTargetPath = repoRoot;
      } else {
        intWtPath = path.join(repoRoot, '.asdlc', 'worktrees', slug, `${runId || 'review'}-fix-int-${round}`);
        const added = git(['worktree', 'add', intWtPath, integrationBranch], repoRoot, { allowFail: true });
        if (added === null || !fs.existsSync(intWtPath)) {
          fixFailureReason = 'could not create fix integration worktree';
          return { ok: false, rounds: round, reason: 'fix_integration_checkout_failed', review };
        }
        mergeTargetPath = intWtPath;
      }
      const merged = mergeTaskNoFf(mergeTargetPath, wt.branch, fixTaskId);
      if (!merged.ok) {
        fixFailureReason = merged.conflict ? 'merge conflict' : 'no changes to merge';
        return { ok: false, rounds: round, reason: merged.conflict ? 'fix_merge_conflict' : 'fix_produced_no_changes', review };
      }

      appendEvent(repoRoot, slug, {
        runId: runId || 'review',
        type: 'merged',
        taskId: fixTaskId,
        payload: { mergeCommit: merged.mergeCommit, taskBranch: wt.branch, reportDigest: testRun.report.reportDigest },
      });
      roundSucceeded = true;
    } catch (err) {
      caughtError = err;
      fixFailureReason = err?.code === 'HARNESS_STALLED'
        ? `stalled after ${err.stallTimeoutMs || 0}ms`
        : (err?.code === 'HARNESS_TIMEOUT' ? 'hard timeout' : (err?.message || 'failed'));
      throw err;
    } finally {
      // On timeout/stall/failure, preserve an in-place fix round's branch and WIP changes
      // instead of discarding them during cleanup.
      if (!roundSucceeded && wt) {
        try {
          const dirty = getDirtyWorktreePaths(wt.worktreePath, { ignorePrefixes: inPlaceIgnore });
          for (const rel of dirty) {
            git(['add', '--', rel], wt.worktreePath, { allowFail: true });
          }
          const stagedDirty = (git(['diff', '--cached', '--name-only'], wt.worktreePath, { allowFail: true }) || '').trim();
          if (stagedDirty) {
            safeCommit(wt.worktreePath, `wip(${fixTaskId}): preserve review-fix work before cleanup`);
          }
          const ahead = Number(git(['rev-list', '--count', `${wt.baseSha}..HEAD`], wt.worktreePath, { allowFail: true }) || 0);
          if (ahead > 0) preservedBranch = wt.branch;
        } catch { /* best-effort preservation */ }
      }
      if (!roundSucceeded) {
        notify({
          type: 'review_fix_done',
          round,
          maxRounds: maxFixRounds,
          ok: false,
          reason: fixFailureReason,
          preservedBranch,
        });
      }
      if (intWtPath && fs.existsSync(intWtPath)) {
        git(['worktree', 'remove', '--force', intWtPath], repoRoot, { allowFail: true });
        fs.rmSync(intWtPath, { recursive: true, force: true });
      }
      if (wt?.inPlace) {
        git(['checkout', '-f', '-q', integrationBranch], repoRoot, { allowFail: true });
        if (!preservedBranch) {
          git(['branch', '-D', wt.branch], repoRoot, { allowFail: true });
        }
      } else if (wt) {
        removeTaskWorktree(repoRoot, wt.worktreePath, preservedBranch ? null : wt.branch);
      }
      if (caughtError && preservedBranch) {
        caughtError.preservedBranch = preservedBranch;
      }
    }
    if (roundSucceeded) {
      notify({
        type: 'review_fix_done',
        round,
        maxRounds: maxFixRounds,
        ok: true,
      });
    }

    notify({
      type: 'review_start',
      afterFixRound: round,
      harness: reviewHarness,
      model: reviewModel,
    });
    review = await invokeReviewSession({
      harness: reviewHarness,
      model: reviewModel,
      repoRoot,
      slug,
      runId,
      integrationBranch,
      baseRef,
      signal,
      adapterOverride: reviewAdapterOverride,
    });
    notify({
      type: 'review_done',
      afterFixRound: round,
      verdict: review.verdict,
      harness: reviewHarness,
      model: reviewModel,
      skipped: Boolean(review.skipped),
    });

    if (review.verdict === 'APPROVE') {
      return { ok: true, rounds: round, review, ...(preservedBranch ? { preservedBranch } : {}) };
    }
  }

  return { ok: false, rounds: maxFixRounds, reason: `review_not_converged_after_${maxFixRounds}_rounds`, review };
}
