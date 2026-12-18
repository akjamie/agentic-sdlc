import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatDuration,
  humanizeReason,
  isRetryableBlockReason,
  summarizeDagTasks,
  renderDagStatusLines,
  createApplyTui,
  createPlanTui,
} from '../src/lib/tui.js';

function makeBufferStream(isTTY = false) {
  let out = '';
  return {
    isTTY,
    write(chunk) {
      out += chunk;
      return true;
    },
    text() {
      return out;
    },
  };
}

test('humanizeReason translates internal codes into readable messages', () => {
  assert.match(humanizeReason('timeout_600000ms'), /timed out after 600s/);
  assert.match(humanizeReason('invalid_red_report:compile_or_env'), /compile\/env error/);
  assert.match(humanizeReason('checkpoint_wave_completed'), /wave checkpoint/);
  assert.match(humanizeReason('harness_quota_exceeded:review:agy'), /quota\/rate limit at review stage \(agy\)/);
  assert.match(humanizeReason('goal_retry_failed:T1:timeout_900000ms'), /T1 failed after retry/);
  assert.equal(isRetryableBlockReason('timeout_300000ms'), true);
  assert.equal(isRetryableBlockReason('invalid_red_report:compile_or_env'), true);
  assert.equal(isRetryableBlockReason('scope_violation'), false);
  assert.equal(formatDuration(45200), '45.2s');
  assert.equal(formatDuration(125000), '2m 5s');
});

test('createApplyTui deduplicates files, caps inline file lines, and prints summary', () => {
  const stream = makeBufferStream(false);
  const tasksDoc = {
    tasks: [
      { id: 'T1', title: 'Task One', ac: ['AC1'] },
      { id: 'T2', title: 'Task Two', ac: ['AC2'] },
    ],
  };
  const initialState = {
    tasks: {
      T1: { status: 'done' },
      T2: { status: 'pending' },
    },
  };
  const tui = createApplyTui({
    slug: 'demo',
    level: 'L1',
    runnerMode: 'guided',
    harness: 'opencode',
    model: 'deepseek-v4.1-flash',
    reviewHarness: 'agy',
    reviewModel: 'gemini-4-hydrogen',
    tasksDoc,
    initialState,
    stream,
  });

  tui.printBanner();
  tui.handleProgress({ type: 'log_path', taskId: 'T2', title: 'Task Two', ac: ['AC2'], logPath: '.sdd/T2.log' });
  for (let i = 1; i <= 8; i++) {
    tui.handleProgress({ type: 'file', taskId: 'T2', action: 'created', file: `src/f${i}.js`, sizeKb: '1.0' });
    tui.handleProgress({ type: 'file', taskId: 'T2', action: 'updated', file: `src/f${i}.js`, sizeKb: '1.1' });
  }
  tui.handleProgress({ type: 'harness_done', taskId: 'T2', durationSec: '12.3', commitCount: 2 });
  tui.handleEvent({ type: 'merged', taskId: 'T2' });
  tui.printReviewStart();
  tui.printSummary({
    status: 'completed',
    durationMs: 15000,
    state: { tasks: { T1: { status: 'done' }, T2: { status: 'done' } } },
  });

  const out = stream.text();
  if (!process.env.CI) {
    assert.match(out, /▄▀█ █▀ █▀▄ █   █▀▀/);
    assert.match(out, /Agentic Engineering Engine/);
  }
  assert.match(out, /demo · L1/);
  assert.match(out, /impl: opencode \(deepseek-v4\.1-flash\) · review: agy \(gemini-4-hydrogen\)/);
  assert.match(out, /\[Review\] agy \(gemini-4-hydrogen\)/);
  assert.match(out, /\[T2\] Task Two \(AC2\)/);
  assert.match(out, /\+2 more file\(s\)/);
  assert.match(out, /TDD red → green → merged\s+\[2\/2 done\]/);
  assert.match(out, /All 2 task\(s\) completed/);
});

test('renderDagStatusLines formats done, retryable, and pending tasks', () => {
  const tasksDoc = {
    tasks: [
      { id: 'T1', title: 'Init' },
      { id: 'T2', title: 'Build' },
      { id: 'T3', title: 'Test' },
    ],
  };
  const dagState = {
    tasks: {
      T1: { status: 'done' },
      T2: { status: 'blocked', reason: 'timeout_300000ms' },
      T3: { status: 'pending' },
    },
  };
  const s = summarizeDagTasks(tasksDoc, dagState);
  assert.equal(s.done.length, 1);
  assert.equal(s.retryable.length, 1);
  assert.equal(s.pending.length, 1);

  const lines = renderDagStatusLines('demo', tasksDoc, dagState, { stream: makeBufferStream(false) }).join('\n');
  assert.match(lines, /1\/3 done · 1 retryable · 1 pending/);
  assert.match(lines, /✓ T1 Init/);
  assert.match(lines, /↻ T2 Build — timed out after 300s/);
  assert.match(lines, /○ T3 Test/);
});

test('createApplyTui drops running count when a task is interrupted', () => {
  const stream = makeBufferStream(true);
  const tasksDoc = {
    tasks: [
      { id: 'T1', title: 'Task One' },
      { id: 'T2', title: 'Task Two' },
      { id: 'T3', title: 'Task Three' },
      { id: 'T4', title: 'Task Four' },
    ],
  };
  const tui = createApplyTui({
    slug: 'demo',
    tasksDoc,
    initialState: {
      tasks: {
        T1: { status: 'done' },
        T2: { status: 'done' },
        T3: { status: 'pending' },
        T4: { status: 'pending' },
      },
    },
    stream,
  });
  tui.printBanner();
  tui.handleEvent({ type: 'task.started', taskId: 'T3' });
  tui.handleEvent({ type: 'task.interrupted', taskId: 'T3', payload: { reason: 'aborted' } });
  tui.handleEvent({ type: 'task.started', taskId: 'T4' });
  const out = stream.text();
  assert.match(out, /Overall \(demo\).*2\/4 \(50%\).*1 running · 1 retryable · 0 pending/);
});

test('createApplyTui renders live Overall parent panel in TTY mode with updating counts', () => {
  const stream = makeBufferStream(true);
  const tasksDoc = {
    tasks: [
      { id: 'T1', title: 'Task One', ac: ['AC1'] },
      { id: 'T2', title: 'Task Two', ac: ['AC2'] },
    ],
  };
  const tui = createApplyTui({
    slug: 'demo',
    level: 'L1',
    runnerMode: 'guided',
    harness: 'opencode',
    tasksDoc,
    initialState: { tasks: { T1: { status: 'pending' }, T2: { status: 'pending' } } },
    stream,
  });

  tui.printBanner();
  tui.handleEvent({ type: 'task.started', taskId: 'T1' });
  tui.handleProgress({ type: 'log_path', taskId: 'T1', title: 'Task One', ac: ['AC1'], logPath: '.sdd/T1.log' });
  tui.handleEvent({ type: 'merged', taskId: 'T1' });
  tui.printSummary({ status: 'paused', pausedReason: 'checkpoint_wave_completed', durationMs: 5000, state: { tasks: { T1: { status: 'done' }, T2: { status: 'pending' } } } });

  const out = stream.text();
  assert.match(out, /Overall \(demo\).*0\/2 \(0%\).*1 running · 1 pending/);
  assert.match(out, /Overall \(demo\).*1\/2 \(50%\).*1 pending/);
});

test('createPlanTui renders ASDLC header with level/track and round progress', () => {
  const stream = makeBufferStream(false);
  const tui = createPlanTui({
    slug: 'demo-plan',
    level: 'L2',
    track: 'dual-pr',
    harness: 'opencode',
    model: 'deepseek-v4.1-flash',
    intakeAttached: 'openspec/changes/demo-plan/intake/',
    stream,
  });

  tui.printBanner();
  tui.startRound(1, 3, '.sdd/changes/demo-plan/runs/plan/round-1.log');
  tui.handleFile('created', 'proposal.md', '4.2');
  tui.finishRound(1, 3, '45.0');

  const out = stream.text();
  assert.match(out, /demo-plan · L2 \(dual-pr\) · harness: opencode \(deepseek-v4\.1-flash\)/);
  assert.match(out, /intake: openspec\/changes\/demo-plan\/intake\//);
  assert.match(out, /\[Spec Round 1\/3\]/);
  assert.match(out, /\+ proposal\.md \(4\.2 KB\)/);
  assert.match(out, /round 1\/3 completed in 45\.0s/);
});
