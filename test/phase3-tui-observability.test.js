import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createApplyTui } from '../src/lib/tui.js';
import { invokeHarness, createHarnessExecutor } from '../src/run/harness.js';
import { runChangeDag } from '../src/run/runner.js';
import { sddChangeDir } from '../src/lib/paths.js';

function makeBufferStream(isTTY = false) {
  let out = '';
  return {
    isTTY,
    write(chunk) { out += chunk; return true; },
    text() { return out; },
  };
}

function gitExec(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function tmpGitRepo(prefix = 'asdlc-phase3-') {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  gitExec(['init', '-q', '-b', 'main'], repo);
  gitExec(['config', 'user.name', 't'], repo);
  gitExec(['config', 'user.email', 't@x'], repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n', 'utf8');
  gitExec(['add', '.'], repo);
  gitExec(['commit', '-q', '-m', 'init'], repo);
  return repo;
}

test('Phase3 TUI: banner has no stale pending count; harness progress and merged stats are visible; pause shows phase/reason', () => {
  const stream = makeBufferStream(false);
  const tui = createApplyTui({
    slug: 'demo',
    tasksDoc: { tasks: [{ id: 'T1', title: 'One' }, { id: 'T2', title: 'Two' }] },
    initialState: { tasks: { T1: { status: 'pending' }, T2: { status: 'pending' } } },
    stream,
  });
  tui.printBanner();
  const bannerOut = stream.text();
  assert.match(bannerOut, /2 task\(s\)/);
  assert.doesNotMatch(bannerOut, /2 pending/);

  tui.handleEvent({ type: 'task.started', taskId: 'T1' });
  tui.handleProgress({ type: 'log_path', taskId: 'T1', title: 'One', harness: 'opencode', logPath: '.sdd/T1.log' });
  tui.handleProgress({ type: 'harness_progress', taskId: 'T1', kind: 'step_start', step: 1, harness: 'opencode' });
  tui.handleProgress({ type: 'harness_progress', taskId: 'T1', kind: 'tool', step: 1, tool: 'read', harness: 'opencode' });
  tui.handleProgress({ type: 'harness_progress', taskId: 'T1', kind: 'step_finish', step: 1, harness: 'opencode' });
  tui.handleProgress({ type: 'harness_done', taskId: 'T1', durationSec: '12.5', commitCount: 2 });
  tui.handleEvent({ type: 'merged', taskId: 'T1', payload: { harnessStats: { steps: 4, tools: 7 } } });
  tui.handleEvent({ type: 'blocked', taskId: 'T2', payload: { reason: 'auto_pr_workspace_failed' } });
  tui.printSummary({
    status: 'paused',
    pausedReason: 'auto_pr_workspace_failed',
    durationMs: 15000,
    state: { phase: 'pr_pending', tasks: { T1: { status: 'done' }, T2: { status: 'blocked' } } },
  });
  const out = stream.text();
  assert.match(out, /4 step\(s\), 7 tool\(s\)/);
  assert.match(out, /Phase: pr_pending/);
  assert.match(out, /Reason: auto_pr_workspace_failed/);
  assert.match(out, /Next: run `asdlc apply demo`/);

  const tty = makeBufferStream(true);
  const tuiTty = createApplyTui({
    slug: 'tty',
    tasksDoc: { tasks: [{ id: 'T1', title: 'One' }] },
    initialState: { tasks: { T1: { status: 'pending' } } },
    stream: tty,
  });
  tuiTty.printBanner();
  tuiTty.handleEvent({ type: 'task.started', taskId: 'T1' });
  tuiTty.handleProgress({ type: 'log_path', taskId: 'T1', title: 'One', harness: 'opencode', logPath: '.sdd/T1.log' });
  tuiTty.handleProgress({ type: 'harness_progress', taskId: 'T1', kind: 'step_start', step: 3, harness: 'opencode' });
  tuiTty.handleProgress({ type: 'harness_progress', taskId: 'T1', kind: 'tool', step: 3, tool: 'read', harness: 'opencode' });
  assert.match(tty.text(), /step 3 · read/);
});

test('Phase3 harness: streams step/tool progress events and records harnessStats', async () => {
  const tmp = tmpGitRepo('asdlc-phase3-harness-');
  try {
    const seen = [];
    const eventScript = `
console.log(JSON.stringify({ type: 'step_start', timestamp: Date.now(), part: {} }));
console.log(JSON.stringify({ type: 'tool_use', timestamp: Date.now() + 5, part: { tool: 'read' } }));
console.log(JSON.stringify({ type: 'step_finish', timestamp: Date.now() + 10, part: { reason: 'tool-calls' } }));
console.log(JSON.stringify({ sessionId: 's1', result: 'done', text: 'done' }));
`;
    const adapter = {
      id: 'mock-stream',
      command: process.execPath,
      useStdin: true,
      buildArgs: () => ['-e', eventScript],
      parseOutput: (stdout) => {
        const line = String(stdout).trim().split(/\r?\n/).filter((l) => l.startsWith('{')).pop();
        const obj = JSON.parse(line);
        return { text: obj.result || 'ok', sessionId: obj.sessionId || null, json: obj };
      },
    };
    await invokeHarness({
      harness: 'opencode',
      role: 'impl',
      prompt: 'x',
      cwd: tmp,
      adapterOverride: adapter,
      onStreamEvent: (ev) => seen.push(ev.type),
    });
    assert.deepEqual(seen, ['step_start', 'tool_use', 'step_finish']);

    // Full executor path: mock adapter commits a change, emits OpenCode progress, trusted test passes.
    fs.mkdirSync(path.join(tmp, '.sdd'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.sdd', 'policy.yaml'), `version: 1\ntest:\n  runner: ${JSON.stringify(`${JSON.stringify(process.execPath)} -e "console.log('TAP version 13\\nok 1 - pass')"`)}\n`, 'utf8');
    fs.writeFileSync(path.join(tmp, '.gitignore'), '.sdd/**/runs/\n.sdd/changes/*/runner-events.jsonl\n.sdd/changes/*/dag-state.json\n', 'utf8');
    gitExec(['add', '.sdd/policy.yaml', '.gitignore'], tmp);
    gitExec(['commit', '-q', '-m', 'policy'], tmp);
    const commitScript = `
const fs = require('fs'); const { execFileSync } = require('child_process');
console.log(JSON.stringify({ type: 'step_start', timestamp: Date.now(), part: {} }));
console.log(JSON.stringify({ type: 'tool_use', timestamp: Date.now() + 2, part: { tool: 'edit' } }));
console.log(JSON.stringify({ type: 'tool_use', timestamp: Date.now() + 3, part: { tool: 'shell' } }));
fs.writeFileSync('done.js', 'export const ok = true;\\n');
execFileSync('git', ['add', 'done.js']);
execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'feat: done']);
console.log(JSON.stringify({ type: 'step_finish', timestamp: Date.now() + 4, part: { reason: 'stop' } }));
console.log(JSON.stringify({ sessionId: 's2', result: 'done', text: 'done' }));
`;
    const execAdapter = {
      id: 'mock-exec-stream',
      command: process.execPath,
      useStdin: true,
      buildArgs: () => ['-e', commitScript],
      parseOutput: adapter.parseOutput,
    };
    const exec = createHarnessExecutor({
      harness: 'opencode',
      repoRoot: tmp,
      slug: 'stream-demo',
      adapterOverride: execAdapter,
    });
    const baseSha = gitExec(['rev-parse', 'HEAD'], tmp);
    const progress = [];
    (exec); // ensure function exists
    const res = await createHarnessExecutor({
      harness: 'opencode',
      repoRoot: tmp,
      slug: 'stream-demo',
      adapterOverride: execAdapter,
      onProgress: (ev) => progress.push(ev),
    })({
      task: { id: 'T1', title: 'Stream', ac: ['AC1'], scope: ['done.js'] },
      worktreePath: tmp,
      baseSha,
      baseRef: 'main',
      runId: 'stream-run',
      timeoutMs: 30000,
    });
    assert.ok(res.harnessStats, 'executor must return harnessStats');
    assert.ok(res.harnessStats.steps >= 1);
    assert.ok(res.harnessStats.tools >= 2);
    assert.ok(progress.some((ev) => ev.type === 'harness_progress' && ev.kind === 'tool'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Phase3 runner: merged ledger event carries harnessStats timing telemetry', async () => {
  const repo = tmpGitRepo('asdlc-phase3-runner-');
  try {
    fs.mkdirSync(path.join(repo, 'openspec', 'changes', 'demo'), { recursive: true });
    fs.mkdirSync(sddChangeDir(repo, 'demo'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'openspec', 'changes', 'demo', 'proposal.md'), '# P\n## Impact\n```yaml\npaths:\n  - done.js\n```\n', 'utf8');
    fs.writeFileSync(path.join(sddChangeDir(repo, 'demo'), 'tasks.yaml'), 'version: 1\ntasks:\n  - id: T1\n    title: One\n    ac: [AC1]\n    scope: [done.js]\n', 'utf8');
    gitExec(['add', '-A'], repo);
    gitExec(['commit', '-q', '-m', 'fixture'], repo);
    const res = await runChangeDag('demo', {
      repoRoot: repo,
      baseRef: 'main',
      concurrency: 1,
      integrationTestEvery: 0,
      executor: async ({ worktreePath }) => {
        fs.writeFileSync(path.join(worktreePath, 'done.js'), 'export const ok = true;\n', 'utf8');
        gitExec(['add', 'done.js'], worktreePath);
        gitExec(['commit', '-q', '-m', 'feat'], worktreePath);
        const sha = gitExec(['rev-parse', 'HEAD'], worktreePath);
        return {
          redCommit: sha,
          greenCommit: sha,
          reportDigest: `sha256:${'a'.repeat(64)}`,
          harnessStats: { steps: 4, tools: 7, stepMs: 1200, elapsedMs: 2500 },
        };
      },
    });
    assert.equal(res.status, 'completed');
    const events = fs.readFileSync(path.join(sddChangeDir(repo, 'demo'), 'runner-events.jsonl'), 'utf8')
      .split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    const merged = events.find((e) => e.type === 'merged');
    assert.equal(merged.payload.harnessStats.steps, 4);
    assert.equal(merged.payload.harnessStats.tools, 7);
    assert.equal(merged.payload.harnessStats.stepMs, 1200);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
