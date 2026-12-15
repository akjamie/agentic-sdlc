import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fail } from '../lib/errors.js';

const RETRYABLE_WIN_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

export function withWindowsRetry(fn, { maxRetries = 8, baseDelayMs = 10 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      if (!RETRYABLE_WIN_CODES.has(err?.code) || attempt === maxRetries) {
        throw err;
      }
      sleepSync(baseDelayMs * (attempt + 1));
    }
  }
  throw lastErr;
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err?.code === 'EPERM') return true;
    return false;
  }
}

export function resolveLocksDir(repoRoot, lockDir = null) {
  return lockDir || path.join(repoRoot, '.asdlc', 'locks');
}

function readLockFile(lockPath) {
  return withWindowsRetry(() => {
    const raw = fs.readFileSync(lockPath, 'utf8');
    return JSON.parse(raw);
  });
}

function tryWriteLockExclusive(lockPath, payload) {
  const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY;
  const fd = withWindowsRetry(() => fs.openSync(lockPath, flags, 0o600));
  try {
    fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function buildPayload({ kind, target, runId, ttlMs, pid = process.pid }) {
  const now = new Date().toISOString();
  const ownerToken = crypto.randomBytes(16).toString('hex');
  return {
    ownerToken,
    pid,
    processIdentity: `${pid}@${os.hostname()}:${Math.floor(process.uptime() * 1000)}`,
    runId: runId || `run-${ownerToken.slice(0, 8)}`,
    kind,
    target,
    createdAt: now,
    heartbeatAt: now,
    ttlMs,
  };
}

function isOwnerProcessLikelyNode(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    // EPERM means PID belongs to another/privileged user (e.g., recycled Windows system service)
    if (err?.code === 'EPERM') return false;
    return false;
  }
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
      if (out && !/node(\.exe)?/i.test(out)) return false;
    } catch { /* fallback to alive */ }
  }
  return true;
}

function isHeartbeatStale(existing) {
  const hbMs = Date.parse(existing?.heartbeatAt || existing?.createdAt || '');
  if (!Number.isFinite(hbMs)) return false;
  const ttl = Number(existing?.ttlMs) || 30000;
  return (Date.now() - hbMs) > Math.max(ttl * 3, 90000);
}

function tryReclaimDeadLock(lockPath, existing) {
  if (!existing || typeof existing !== 'object') {
    // Corrupted / empty lock file: only remove if it's older than 2s to avoid racing mid-write
    try {
      const stat = fs.statSync(lockPath);
      if (Date.now() - stat.mtimeMs < 2000) return false;
      withWindowsRetry(() => fs.unlinkSync(lockPath));
      return true;
    } catch {
      return false;
    }
  }

  // Never steal a lock whose owner process is still alive, UNLESS heartbeat is stale AND
  // the PID no longer belongs to a Node process (e.g. Windows recycled PID to a system service).
  if (isProcessAlive(existing.pid)) {
    if (!(isHeartbeatStale(existing) && !isOwnerProcessLikelyNode(existing.pid))) {
      return false;
    }
  }

  // Owner process is dead; verify token before unlinking so we don't unlink a newly acquired lock
  try {
    const current = readLockFile(lockPath);
    if (current?.ownerToken !== existing.ownerToken) return false;
    withWindowsRetry(() => fs.unlinkSync(lockPath));
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return true;
    return false;
  }
}

/**
 * Atomically acquire a named lock file.
 * Returns { acquired: true, handle } or { acquired: false, conflict }.
 */
export function tryAcquireLock(lockPath, { kind, target, runId, ttlMs = 30000, pid = process.pid } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const payload = buildPayload({ kind, target, runId, ttlMs, pid });

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      tryWriteLockExclusive(lockPath, payload);
      return {
        acquired: true,
        handle: {
          lockPath,
          ...payload,
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;

      let existing = null;
      try {
        existing = readLockFile(lockPath);
      } catch (readErr) {
        if (readErr?.code === 'ENOENT') continue;
      }

      if (tryReclaimDeadLock(lockPath, existing)) {
        continue;
      }

      return {
        acquired: false,
        conflict: existing,
      };
    }
  }

  return { acquired: false, conflict: null };
}

export function renewLock(handle) {
  if (!handle?.lockPath || !handle?.ownerToken) return false;
  try {
    const current = readLockFile(handle.lockPath);
    if (current?.ownerToken !== handle.ownerToken) return false;
    const updated = {
      ...current,
      heartbeatAt: new Date().toISOString(),
    };
    const tmp = `${handle.lockPath}.${handle.ownerToken.slice(0, 8)}.tmp`;
    withWindowsRetry(() => {
      fs.writeFileSync(tmp, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, handle.lockPath);
    });
    handle.heartbeatAt = updated.heartbeatAt;
    return true;
  } catch {
    return false;
  }
}

export function releaseLock(handle) {
  if (!handle?.lockPath || !handle?.ownerToken) return false;
  try {
    const current = readLockFile(handle.lockPath);
    if (current?.ownerToken !== handle.ownerToken) return false;
    withWindowsRetry(() => fs.unlinkSync(handle.lockPath));
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return true;
    return false;
  }
}

/**
 * Acquire single-writer lease for a Change.
 * Throws RUN_ALREADY_ACTIVE if another live Runner holds the lease.
 */
export function acquireChangeLease(repoRoot, slug, { runId, ttlMs = 30000, lockDir = null, pid = process.pid } = {}) {
  const dir = resolveLocksDir(repoRoot, lockDir);
  const lockPath = path.join(dir, `lease-${slug}.lock`);
  const res = tryAcquireLock(lockPath, {
    kind: 'change-lease',
    target: slug,
    runId,
    ttlMs,
    pid,
  });

  if (!res.acquired) {
    const holder = res.conflict || {};
    fail(
      `change '${slug}' already has an active Runner (runId=${holder.runId || 'unknown'}, pid=${holder.pid || 'unknown'})`,
      {
        code: 'RUN_ALREADY_ACTIVE',
        hint: `Inspect progress with \`asdlc status ${slug} --json\` or wait for the active run to finish.`,
      }
    );
  }

  return res.handle;
}

/**
 * Try once to acquire a slot from 0..capacity-1.
 */
export function tryAcquireSlot(repoRoot, kind, { capacity = 1, runId, ttlMs = 30000, lockDir = null, pid = process.pid } = {}) {
  const dir = resolveLocksDir(repoRoot, lockDir);
  for (let idx = 0; idx < capacity; idx += 1) {
    const lockPath = path.join(dir, `${kind}-slot-${idx}.lock`);
    const res = tryAcquireLock(lockPath, {
      kind,
      target: String(idx),
      runId,
      ttlMs,
      pid,
    });
    if (res.acquired) {
      return { acquired: true, slotIndex: idx, handle: res.handle };
    }
  }
  return { acquired: false, slotIndex: -1, handle: null };
}

/**
 * Acquire a cross-process slot (worker-slot or test-slot), waiting up to waitTimeoutMs.
 */
export async function acquireSlot(
  repoRoot,
  kind,
  { capacity = 1, runId, ttlMs = 30000, waitTimeoutMs = 60000, pollMs = 50, lockDir = null, signal = null } = {}
) {
  const deadline = Date.now() + waitTimeoutMs;
  while (true) {
    if (signal?.aborted) {
      fail(`aborted while waiting for ${kind} slot`, { code: 'ABORTED' });
    }
    const res = tryAcquireSlot(repoRoot, kind, { capacity, runId, ttlMs, lockDir });
    if (res.acquired) return res.handle;

    if (Date.now() >= deadline) {
      fail(`timed out waiting for ${kind} slot (capacity=${capacity})`, {
        code: 'SLOT_TIMEOUT',
        hint: 'Wait for other active runs/tasks to release slots or increase capacity in policy.',
      });
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
