import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  acquireChangeLease,
  tryAcquireLock,
  renewLock,
  releaseLock,
  tryAcquireSlot,
  acquireSlot,
  isProcessAlive,
} from '../src/run/locks.js';
import { spawnSupervised, formatShellCommand } from '../src/run/process.js';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('M0 Locks: Change lease enforces single-writer RUN_ALREADY_ACTIVE and releases cleanly', () => {
  const tmp = makeTmpDir('asdlc-lock-lease-');
  try {
    const lease1 = acquireChangeLease(tmp, 'feat-pay', { runId: 'run-alpha' });
    assert.equal(lease1.target, 'feat-pay');
    assert.equal(lease1.runId, 'run-alpha');

    assert.throws(
      () => acquireChangeLease(tmp, 'feat-pay', { runId: 'run-beta' }),
      (err) => err.code === 'RUN_ALREADY_ACTIVE' && /run-alpha/.test(err.message)
    );

    assert.equal(renewLock(lease1), true);
    assert.equal(releaseLock(lease1), true);

    const lease2 = acquireChangeLease(tmp, 'feat-pay', { runId: 'run-beta' });
    assert.equal(lease2.runId, 'run-beta');
    releaseLock(lease2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M0 Locks: never steals a lock held by a live PID even if heartbeatAt is old', () => {
  const tmp = makeTmpDir('asdlc-lock-live-');
  try {
    const lockPath = path.join(tmp, 'live.lock');
    const res1 = tryAcquireLock(lockPath, {
      kind: 'worker-slot',
      target: '0',
      runId: 'run-live',
      pid: process.pid,
      ttlMs: 1,
    });
    assert.equal(res1.acquired, true);

    // Backdate heartbeatAt to simulate delayed heartbeat while process is still alive
    const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    raw.heartbeatAt = '2020-01-01T00:00:00.000Z';
    fs.writeFileSync(lockPath, JSON.stringify(raw), 'utf8');

    const res2 = tryAcquireLock(lockPath, {
      kind: 'worker-slot',
      target: '0',
      runId: 'run-thief',
    });
    assert.equal(res2.acquired, false);
    assert.equal(res2.conflict.runId, 'run-live');

    releaseLock(res1.handle);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M0 Locks: reclaims stale lock when owner PID is dead', async () => {
  const tmp = makeTmpDir('asdlc-lock-dead-');
  try {
    // Spawn a child that exits immediately so we get a guaranteed-dead PID
    const child = spawn(process.execPath, ['-e', 'process.exit(0)']);
    const deadPid = child.pid;
    await new Promise((r) => child.on('close', r));

    // Wait briefly for OS process table cleanup
    for (let i = 0; i < 20 && isProcessAlive(deadPid); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(isProcessAlive(deadPid), false);

    const lockPath = path.join(tmp, 'stale.lock');
    const res1 = tryAcquireLock(lockPath, {
      kind: 'change-lease',
      target: 'dead-change',
      runId: 'run-dead',
      pid: deadPid,
    });
    assert.equal(res1.acquired, true);

    const res2 = tryAcquireLock(lockPath, {
      kind: 'change-lease',
      target: 'dead-change',
      runId: 'run-reclaimed',
      pid: process.pid,
    });
    assert.equal(res2.acquired, true);
    assert.equal(res2.handle.runId, 'run-reclaimed');
    releaseLock(res2.handle);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M0 Locks: cross-process worker/test slot contention enforces capacity', async () => {
  const tmp = makeTmpDir('asdlc-lock-slots-');
  try {
    const slot0 = tryAcquireSlot(tmp, 'test', { capacity: 1, runId: 'parent' });
    assert.equal(slot0.acquired, true);

    // Second contender cannot acquire when capacity=1
    const denied = tryAcquireSlot(tmp, 'test', { capacity: 1, runId: 'contender' });
    assert.equal(denied.acquired, false);

    // Release after 150ms; async waiter should acquire it
    setTimeout(() => releaseLock(slot0.handle), 150);
    const waited = await acquireSlot(tmp, 'test', {
      capacity: 1,
      runId: 'waiter',
      waitTimeoutMs: 3000,
      pollMs: 25,
    });
    assert.equal(waited.runId, 'waiter');
    releaseLock(waited);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M0 Process Supervision: kills entire process tree (parent + grandchild) on timeout and streams output', async () => {
  const tmp = makeTmpDir('asdlc-proc-tree-');
  const pidFile = path.join(tmp, 'grandchild.pid');
  try {
    const script = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid), 'utf8');
      console.log('PARENT_READY');
      setTimeout(() => {}, 30000);
    `;

    let streamed = '';
    const res = await spawnSupervised(process.execPath, ['-e', script], {
      timeoutMs: 400,
      onStdout: (chunk) => { streamed += chunk; },
    });

    assert.equal(res.timedOut, true);
    assert.match(streamed, /PARENT_READY/);

    if (fs.existsSync(pidFile)) {
      const gcPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      // Allow OS a brief moment to reap killed process
      for (let i = 0; i < 20 && isProcessAlive(gcPid); i += 1) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(isProcessAlive(gcPid), false, `grandchild PID ${gcPid} should have been terminated`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M0 Process Supervision: idle watchdog kills silent child before hard timeout', async () => {
  const res = await spawnSupervised(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    timeoutMs: 5000,
    idleTimeoutMs: 300,
  });
  assert.equal(res.idleTimedOut, true);
  assert.equal(res.timedOut, false);
  assert.ok(res.durationMs < 3000, `expected idle kill near 300ms, got ${res.durationMs}ms`);
});

test('M0 Process Supervision: periodic output resets idle watchdog and hard timeout still applies', async () => {
  const script = "setInterval(() => process.stdout.write('.'), 100); setTimeout(() => {}, 30000);";
  const res = await spawnSupervised(process.execPath, ['-e', script], {
    timeoutMs: 1000,
    idleTimeoutMs: 450,
  });
  assert.equal(res.idleTimedOut, false);
  assert.equal(res.timedOut, true);
  assert.ok(res.stdout.length > 0);
});

test('M0 Process Supervision: external heartbeat resets idle watchdog and hard timeout still applies', async () => {
  let lastExternal = Date.now();
  const beat = setInterval(() => { lastExternal = Date.now(); }, 100);
  try {
    const res = await spawnSupervised(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      timeoutMs: 900,
      idleTimeoutMs: 350,
      heartbeat: () => lastExternal,
    });
    assert.equal(res.idleTimedOut, false);
    assert.equal(res.timedOut, true);
  } finally {
    clearInterval(beat);
  }
});

test('M0 Process Supervision: kills shell-wrapped child and grandchild on timeout', async () => {
  const tmp = makeTmpDir('asdlc-shell-tree-');
  const pidFile = path.join(tmp, 'grandchild.pid');
  const scriptFile = path.join(tmp, 'parent.cjs');
  try {
    fs.writeFileSync(scriptFile, `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid), 'utf8');
      console.log('PARENT_READY');
      setTimeout(() => {}, 30000);
    `, 'utf8');
    const cmd = formatShellCommand(process.execPath, [scriptFile]);
    const res = await spawnSupervised(cmd, { shell: true, timeoutMs: 500 });
    assert.equal(res.timedOut, true);
    if (fs.existsSync(pidFile)) {
      const gcPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      for (let i = 0; i < 20 && isProcessAlive(gcPid); i += 1) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(isProcessAlive(gcPid), false, `shell grandchild PID ${gcPid} should be terminated`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M0 Process Supervision (POSIX): signal-killed child reports non-zero exitCode', { skip: process.platform === 'win32' }, async () => {
  const res = await spawnSupervised(process.execPath, ['-e', "process.kill(process.pid, 'SIGKILL')"]);
  assert.equal(res.signal, 'SIGKILL');
  assert.ok(res.exitCode > 0, `expected non-zero exitCode for SIGKILL, got ${res.exitCode}`);
});
