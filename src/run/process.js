import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';

/**
 * Default wall-clock budget for executing one task's harness phase.
 * Kept in one place so runner, harness executor, and `asdlc apply` cannot drift.
 */
export const DEFAULT_TASK_TIMEOUT_MS = 900000;

/**
 * Extra watchdog grace for deterministic verification/self-heal work that happens
 * after the harness phase (trusted tests have their own per-run timeouts).
 */
export const DEFAULT_EXECUTOR_VERIFICATION_GRACE_MS = 660000;

/**
 * Kill a process and its entire descendant tree.
 * On Windows, uses `taskkill /F /T /PID <pid>` with fallback to `process.kill`.
 * On POSIX, kills the process group `-pid` when detached, with fallback to `pid`.
 */
export function killProcessTree(pid, { platform = process.platform } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (platform === 'win32') {
    try {
      const res = spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      });
      if (res.status === 0) return true;
    } catch {
      // fall through to process.kill
    }
    try {
      process.kill(pid, 'SIGKILL');
      return true;
    } catch {
      return false;
    }
  }

  try {
    process.kill(-pid, 'SIGKILL');
    return true;
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
      return true;
    } catch {
      return false;
    }
  }
}

export function formatShellCommand(command, args = []) {
  if (!args || args.length === 0) return command;
  const quoteArg = (a) => {
    const s = String(a);
    if (s.length > 0 && /^[A-Za-z0-9._:/=-]+$/.test(s)) return s;
    if (process.platform === 'win32') {
      return `"${s.replace(/"/g, '\\"')}"`;
    }
    return `'${s.replace(/'/g, `'\\''`)}'`;
  };
  return [quoteArg(command), ...args.map(quoteArg)].join(' ');
}

/**
 * Spawn an async child process with streaming stdout/stderr, wall-clock timeout,
 * AbortSignal cancellation, and full process-tree cleanup on timeout/abort.
 */
export function spawnSupervised(command, argsOrOpts = [], maybeOpts = {}) {
  let args = [];
  let opts = {};
  if (Array.isArray(argsOrOpts)) {
    args = argsOrOpts;
    opts = maybeOpts || {};
  } else {
    opts = argsOrOpts || {};
  }

  const {
    cwd = process.cwd(),
    env = {},
    timeoutMs = 0,
    signal = null,
    input = null,
    shell = !Array.isArray(argsOrOpts),
    onStdout = null,
    onStderr = null,
  } = opts;

  const mergedEnv = { ...process.env, ...env };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete mergedEnv[k];
  }

  return new Promise((resolve) => {
    const start = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timer = null;
    let forceFinishTimer = null;

    if (signal?.aborted) {
      resolve({
        exitCode: 1,
        stdout: '',
        stderr: 'Aborted before start',
        timedOut: false,
        aborted: true,
        durationMs: 0,
        signal: 'SIGKILL',
      });
      return;
    }

    const spawnCmd = shell && args.length > 0 ? formatShellCommand(command, args) : command;
    const spawnArgs = shell && args.length > 0 ? [] : args;

    const child = spawn(spawnCmd, spawnArgs, {
      cwd,
      env: mergedEnv,
      shell,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (forceFinishTimer) {
        clearTimeout(forceFinishTimer);
        forceFinishTimer = null;
      }
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const finish = (exitCode, exitSignal = null) => {
      if (settled) return;
      settled = true;
      cleanup();
      let resolvedCode = exitCode;
      if (resolvedCode === null || resolvedCode === undefined) {
        if (exitSignal) {
          const sigNum = os.constants?.signals?.[exitSignal];
          resolvedCode = Number.isInteger(sigNum) ? 128 + sigNum : 1;
        } else {
          resolvedCode = timedOut || aborted ? 1 : 0;
        }
      }
      resolve({
        exitCode: resolvedCode,
        stdout,
        stderr,
        timedOut,
        aborted,
        durationMs: Date.now() - start,
        signal: exitSignal,
      });
    };

    // If the child (or an orphaned grandchild) keeps stdio open after kill attempts,
    // don't let the supervised invocation hang forever: close streams and settle.
    const scheduleForceFinish = () => {
      if (forceFinishTimer || settled) return;
      forceFinishTimer = setTimeout(() => {
        try { child.stdout?.destroy(); } catch { /* ignore */ }
        try { child.stderr?.destroy(); } catch { /* ignore */ }
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        finish(timedOut || aborted ? 1 : 0, null);
      }, 2500);
      forceFinishTimer?.unref?.();
    };

    const onAbort = () => {
      aborted = true;
      if (child.pid) killProcessTree(child.pid);
      scheduleForceFinish();
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) killProcessTree(child.pid);
        scheduleForceFinish();
      }, timeoutMs);
    }

    child.stdout?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdout += text;
      if (onStdout) onStdout(text);
    });

    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderr += text;
      if (onStderr) onStderr(text);
    });

    child.stdin?.on('error', () => { /* ignore EPIPE/EOF if child closes stdin early */ });
    if (input !== null && input !== undefined) {
      child.stdin?.write(input);
    }
    child.stdin?.end();

    child.on('error', (err) => {
      stderr += err?.message ? `\n${err.message}` : '';
      finish(1, null);
    });

    child.on('close', (code, exitSignal) => {
      finish(code, exitSignal);
    });
  });
}
