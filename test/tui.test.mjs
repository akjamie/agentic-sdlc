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
  renderPreflightLines,
  printPreflightReport,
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
  assert.equal(isRetryableBlockReason('stalled_300000ms'), true);
  assert.match(humanizeReason('stalled_300000ms'), /no progress for 300s/);
  assert.equal(isRetryableBlockReason('invalid_red_report:compile_or_env'), true);
  assert.equal(isRetryableBlockReason('scope_violation'), false);
  assert.equal(formatDuration(45200), '45.2s');
  assert.equal(formatDuration(125000), '2m 5s');
});

test('preflight report stays compact by default, expands only in verbose, and is silent in quiet/json', () => {
  const compact = renderPreflightLines({
    sourceBranch: 'main',
    sourceRef: 'origin/main',
    sourceSha: '1234567890abcdef',
    switchedFrom: 'feat/old',
    fastForwarded: 2,
    stream: makeBufferStream(false),
  }).join('\n');
  assert.match(compact, /✓ preflight passed/);
  assert.match(compact, /origin\/main@12345678/);
  assert.match(compact, /switched from feat\/old/);
  assert.match(compact, /fast-forwarded 2 commit\(s\)/);
  assert.doesNotMatch(compact, /worktree clean|source branch/);

  const verbose = renderPreflightLines({
    sourceBranch: 'main',
    sourceRef: 'origin/main',
    sourceSha: '1234567890abcdef',
    switchedFrom: 'feat/old',
    fastForwarded: 2,
    verbose: true,
    stream: makeBufferStream(false),
  }).join('\n');
  assert.match(verbose, /Preflight/);
  assert.match(verbose, /worktree clean/);
  assert.match(verbose, /source branch main/);
  assert.match(verbose, /fast-forwarded 2 commit\(s\)/);

  const quietStream = makeBufferStream(false);
  printPreflightReport({ sourceBranch: 'main', sourceRef: 'origin/main', sourceSha: 'abc', quiet: true, stream: quietStream });
  assert.equal(quietStream.text(), '');
  const jsonStream = makeBufferStream(false);
  printPreflightReport({ sourceBranch: 'main', sourceRef: 'origin/main', sourceSha: 'abc', json: true, stream: jsonStream });
  assert.equal(jsonStream.text(), '');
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
    verbosity: 'verbose',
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
  assert.match(out, /✓ \[T2\] Task Two · 12\.3s, 2 commit\(s\) \[2\/2\]/);
  assert.match(out, /All 2 task\(s\) completed/);
  assert.match(out, /Done \(2\):\s+T1, T2/);
});

test('createApplyTui normal and quiet modes stay compact and keep failures actionable', () => {
  const makeTasks = () => ({
    tasks: [
      { id: 'T1', title: 'Task One', ac: ['AC1'] },
      { id: 'T2', title: 'Task Two', ac: ['AC2'] },
      { id: 'T3', title: 'Task Three', ac: ['AC3'] },
    ],
  });
  const initialState = {
    tasks: {
      T1: { status: 'done' },
      T2: { status: 'pending' },
      T3: { status: 'pending' },
    },
  };
  const normalStream = makeBufferStream(false);
  const normal = createApplyTui({
    slug: 'demo',
    tasksDoc: makeTasks(),
    initialState,
    stream: normalStream,
  });
  normal.printBanner();
  normal.handleProgress({ type: 'log_path', taskId: 'T2', title: 'Task Two', ac: ['AC2'], logPath: '.sdd/T2.log' });
  normal.handleProgress({ type: 'file', taskId: 'T2', action: 'created', file: 'src/a.js', sizeKb: '1.0' });
  normal.handleProgress({ type: 'file', taskId: 'T2', action: 'updated', file: 'src/b.js', sizeKb: '2.0' });
  normal.handleProgress({ type: 'harness_done', taskId: 'T2', durationSec: '12.3', commitCount: 2 });
  normal.handleEvent({ type: 'merged', taskId: 'T2' });
  normal.handleProgress({ type: 'log_path', taskId: 'T3', title: 'Task Three', ac: ['AC3'], logPath: '.sdd/T3.log' });
  normal.handleEvent({ type: 'blocked', taskId: 'T3', payload: { reason: 'harness_quota_exceeded:impl:opencode' } });
  normal.printSummary({
    status: 'paused',
    pausedReason: 'harness_quota_exceeded:impl:opencode',
    durationMs: 15000,
    state: {
      tasks: {
        T1: { status: 'done' },
        T2: { status: 'done' },
        T3: { status: 'blocked' },
      },
    },
  });
  const normalOut = normalStream.text();
  assert.doesNotMatch(normalOut, /▸ \[T2\]/);
  assert.doesNotMatch(normalOut, /log: \.sdd\/T2\.log/);
  assert.doesNotMatch(normalOut, /src\/a\.js|src\/b\.js|\+1 more file/);
  assert.match(normalOut, /✓ \[T2\] Task Two · 12\.3s, 2 commit\(s\) \[2\/3\]/);
  assert.match(normalOut, /harness quota\/rate limit at impl stage/);
  assert.match(normalOut, /log: \.sdd\/T3\.log/);
  assert.match(normalOut, /Paused: harness quota\/rate limit/);
  assert.doesNotMatch(normalOut, /Done \(2\): T1, T2/);

  const quietStream = makeBufferStream(false);
  const quiet = createApplyTui({
    slug: 'demo',
    tasksDoc: makeTasks(),
    initialState,
    verbosity: 'quiet',
    stream: quietStream,
  });
  quiet.printBanner();
  quiet.handleProgress({ type: 'log_path', taskId: 'T2', title: 'Task Two', ac: ['AC2'], logPath: '.sdd/T2.log' });
  quiet.handleProgress({ type: 'file', taskId: 'T2', action: 'created', file: 'src/a.js', sizeKb: '1.0' });
  quiet.handleEvent({ type: 'merged', taskId: 'T2' });
  quiet.handleProgress({ type: 'log_path', taskId: 'T3', title: 'Task Three', ac: ['AC3'], logPath: '.sdd/T3.log' });
  quiet.handleEvent({ type: 'blocked', taskId: 'T3', payload: { reason: 'harness_quota_exceeded:review:agy' } });
  quiet.printSummary({
    status: 'paused',
    pausedReason: 'harness_quota_exceeded:review:agy',
    durationMs: 15000,
    state: {
      tasks: {
        T1: { status: 'done' },
        T2: { status: 'done' },
        T3: { status: 'blocked' },
      },
    },
  });
  const quietOut = quietStream.text();
  assert.doesNotMatch(quietOut, /m2|Agentic Engineering Engine|\[T2\]|Task Two/);
  assert.match(quietOut, /harness quota\/rate limit at review stage \(agy\)/);
  assert.match(quietOut, /Paused: harness quota\/rate limit/);
  assert.match(quietOut, /Blocked \(1\):\s+T3/);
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

  const lines = renderDagStatusLines('demo', tasksDoc, dagState, {
    stream: makeBufferStream(false),
  }).join('\n');
  assert.match(lines, /1\/3 done · 1 retryable · 1 pending/);
  assert.doesNotMatch(lines, /✓ T1 Init/);
  assert.match(lines, /↻ T2 Build — timed out after 300s/);
  assert.match(lines, /○ T3 Test/);

  const verboseLines = renderDagStatusLines('demo', tasksDoc, dagState, {
    stream: makeBufferStream(false),
    verbose: true,
  }).join('\n');
  assert.match(verboseLines, /✓ T1 Init/);
  assert.match(verboseLines, /↻ T2 Build/);
  assert.match(verboseLines, /○ T3 Test/);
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

test('createApplyTui handles integration failure retry and final blocked output', () => {
  const stream = makeBufferStream(false);
  const tui = createApplyTui({
    slug: 'demo',
    level: 'L1',
    runnerMode: 'goal',
    harness: 'opencode',
    model: 'm1',
    stream,
  });
  tui.handleProgress({ type: 'log_path', taskId: 'T1', title: 'Task One', ac: ['AC1'], logPath: '.sdd/T1-a2.log' });
  tui.handleEvent({
    type: 'task.interrupted',
    taskId: 'T1',
    payload: {
      reason: 'integration_test_failed:exit_1',
      exitCode: 1,
      retryAttempt: 2,
      maxAttempts: 2,
      integrationLog: '.sdd/integration-T1-a1.log',
    },
  });
  tui.handleEvent({
    type: 'blocked',
    taskId: 'T1',
    payload: {
      reason: 'max_iterations_exhausted:2 (integration_test_failed:exit_1)',
      integrationLog: '.sdd/integration-T1-a2.log',
    },
  });
  const out = stream.text();
  assert.match(out, /↻ .*\[T1\].*integration test failed \(exit 1\) · retry 2\/2/);
  assert.match(out, /failed after 2 attempt\(s\) · integration test failed \(exit 1\)/);
  assert.match(out, /integration log: \.sdd\/integration-T1-a2\.log/);
  assert.doesNotMatch(out, /✓.*\[T1\]/);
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

test('createApplyTui renders review verdicts and review-fix phase progress', () => {
  const stream = makeBufferStream(false);
  const tui = createApplyTui({
    slug: 'demo',
    harness: 'opencode',
    reviewHarness: 'agy',
    model: 'm1',
    tasksDoc: { tasks: [] },
    stream,
  });
  tui.printReviewStart('agy', 'gemini');
  tui.handleReviewProgress({ type: 'review_done', afterFixRound: 0, verdict: 'REQUEST_CHANGES', harness: 'agy' });
  tui.handleReviewProgress({ type: 'review_fix_start', round: 1, maxRounds: 2, harness: 'opencode', model: 'm1', logPath: '.sdd/fix.log' });
  tui.handleReviewProgress({ type: 'review_fix_done', round: 1, maxRounds: 2, ok: true });
  tui.handleReviewProgress({ type: 'review_start', afterFixRound: 1, harness: 'agy', model: 'gemini' });
  tui.handleReviewProgress({ type: 'review_done', afterFixRound: 1, verdict: 'APPROVE', harness: 'agy' });
  tui.printSummary({ status: 'completed', durationMs: 1000, state: { tasks: {} } });
  const out = stream.text();
  assert.match(out, /▸ \[Review\] agy \(gemini\)/);
  assert.match(out, /\[Review\] agy: REQUEST_CHANGES/);
  assert.match(out, /\[review-fix 1\/2\] opencode \(m1\)/);
  assert.match(out, /\[review-fix 1\/2\] merged/);
  assert.match(out, /\[Review after fix 1\] agy: APPROVE/);
  assert.doesNotMatch(out, /running '/);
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
    verbosity: 'verbose',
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
  assert.match(out, /log: .*round-1\.log/);
  assert.match(out, /\+ proposal\.md \(4\.2 KB\)/);
  assert.match(out, /round 1\/3 completed in 45\.0s/);

  const compactStream = makeBufferStream(false);
  const compact = createPlanTui({
    slug: 'demo-plan',
    harness: 'opencode',
    stream: compactStream,
  });
  compact.printBanner();
  compact.startRound(1, 3, '.sdd/plan/round-1.log');
  compact.handleFile('created', 'proposal.md', '4.2');
  compact.handleIdle(130, 130);
  compact.finishRound(1, 3, '45.0');
  const compactOut = compactStream.text();
  assert.doesNotMatch(compactOut, /log: \.sdd\/plan/);
  assert.doesNotMatch(compactOut, /\+ proposal\.md/);
  assert.match(compactOut, /'opencode' is still working \(no output 130s/);
  assert.match(compactOut, /round 1\/3 completed in 45\.0s/);
});

test('createApplyTui separates root-cause blocked tasks from upstream_dependency_blocked noise in summary', () => {
  const stream = makeBufferStream(false);
  const tui = createApplyTui({
    slug: 'demo-blocked',
    tasksDoc: {
      tasks: [
        { id: 'T1', title: 'Upstream' },
        { id: 'T2', title: 'Downstream A' },
        { id: 'T3', title: 'Downstream B' },
      ],
    },
    stream,
  });
  tui.printSummary({
    status: 'paused',
    pausedReason: 'goal_retry_failed:T1:green_modified_test_files: packages/bot/test/performance.test.ts',
    durationMs: 12000,
    state: {
      phase: 'planned',
      tasks: {
        T1: { status: 'blocked', reason: 'green_modified_test_files: packages/bot/test/performance.test.ts' },
        T2: { status: 'blocked', reason: 'upstream_dependency_blocked' },
        T3: { status: 'blocked', reason: 'upstream_dependency_blocked' },
      },
    },
  });
  const out = stream.text();
  assert.match(out, /Blocked \(1\):\s+T1/);
  assert.match(out, /Retryable \(2\):\s+T2, T3/);
  assert.match(out, /green phase modified test file\(s\)/);
});
