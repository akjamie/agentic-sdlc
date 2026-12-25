import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { sddChangeDir, changeDir, resolveTasksYamlPath } from '../src/lib/paths.js';
import { ledgerPath, dagStatePath } from '../src/run/ledger.js';
import { resolveHarnessConfig, validateHarness } from '../src/lib/config.js';
import {
  getHarnessAdapter,
  invokeHarness,
  buildTaskPrompt,
  buildScopeContextDigest,
  createHarnessExecutor,
  invokeReviewSession,
  parseReviewVerdict,
  REVIEW_VERDICT_SCHEMA,
  buildReviewVerdictRepairPrompt,
  parseJsonOutput,
  validateModelName,
  probeHarnessSync,
  VALID_HARNESSES,
} from '../src/run/harness.js';
import { loadLedger, deriveState } from '../src/run/ledger.js';
import { runChangeDag } from '../src/run/runner.js';
import { git } from '../src/lib/git.js';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('SDD Layout: ledger and dag-state live under .sdd/changes/<slug>/ separate from openspec/', () => {
  const repo = '/tmp/repo-demo';
  assert.match(ledgerPath(repo, 'feat-x').replace(/\\/g, '/'), /\.sdd\/changes\/feat-x\/runner-events\.jsonl$/);
  assert.match(dagStatePath(repo, 'feat-x').replace(/\\/g, '/'), /\.sdd\/changes\/feat-x\/dag-state\.json$/);
  assert.match(sddChangeDir(repo, 'feat-x').replace(/\\/g, '/'), /\.sdd\/changes\/feat-x$/);
  assert.match(changeDir(repo, 'feat-x').replace(/\\/g, '/'), /openspec\/changes\/feat-x$/);
});

test('Harness Config: validates adapters and resolves CLI > Env > Repo > Global precedence', () => {
  for (const h of VALID_HARNESSES) {
    const adapter = getHarnessAdapter(h);
    assert.equal(adapter.id, h);
    assert.ok(Array.isArray(adapter.buildArgs({ prompt: 'hi', model: 'm1', role: 'impl' })));
  }

  // Verify agy review role isolates session via --new-project
  const agyReviewArgs = getHarnessAdapter('agy').buildArgs({ prompt: 'review', model: 'gemini-pro', role: 'review' });
  assert.ok(agyReviewArgs.includes('--new-project'));
  assert.ok(agyReviewArgs.includes('--model'));
  assert.ok(agyReviewArgs.includes('gemini-pro'));

  // Verify opencode uses `run --auto --format json --model <model>`
  const opencodeArgs = getHarnessAdapter('opencode').buildArgs({ prompt: 'impl', model: 'agent-plan/glm-5.4', role: 'impl' });
  assert.deepEqual(opencodeArgs, ['run', '--standalone', '--auto', '--format', 'json', '--model', 'agent-plan/glm-5.4']);

  assert.throws(() => validateHarness('unknown-cli'), (err) => err.code === 'INVALID_HARNESS');

  const tmp = makeTmpDir('asdlc-hcfg-');
  const emptyPath = path.join(tmp, 'empty.yaml');
  fs.writeFileSync(emptyPath, '{}\n', 'utf8');
  const defaults = resolveHarnessConfig({ customGlobalPath: emptyPath });
  assert.equal(defaults.harness, 'opencode');
  assert.equal(defaults.harnessExplicit, false);
  assert.equal(defaults.reviewHarness, 'opencode');
  assert.equal(defaults.implModel, null);
  assert.equal(defaults.reviewModel, null);

  const globalPath = path.join(tmp, 'config.yaml');
  fs.writeFileSync(globalPath, 'runner:\n  harness: agy\n  model: g-impl\n', 'utf8');

  const fromGlobal = resolveHarnessConfig({ customGlobalPath: globalPath });
  assert.equal(fromGlobal.harness, 'agy');
  assert.equal(fromGlobal.harnessExplicit, true);
  assert.equal(fromGlobal.reviewHarness, 'agy'); // falls back to runner.harness
  assert.equal(fromGlobal.implModel, 'g-impl');
  assert.equal(fromGlobal.reviewModel, 'g-impl'); // falls back to runner.model

  const fromCli = resolveHarnessConfig({
    cliHarness: 'claude',
    cliReviewHarness: 'codex',
    cliImplModel: 'cli-impl',
    cliReviewModel: 'cli-rev',
    customGlobalPath: globalPath,
  });
  assert.equal(fromCli.harness, 'claude');
  assert.equal(fromCli.reviewHarness, 'codex');
  assert.equal(fromCli.implModel, 'cli-impl');
  assert.equal(fromCli.reviewModel, 'cli-rev');

  // Accept snake_case and camelCase flat aliases while keeping nested canonical.
  for (const [harnessKey, modelKey] of [
    ['review_harness', 'review_model'],
    ['reviewHarness', 'reviewModel'],
  ]) {
    const aliasPath = path.join(tmp, `alias-${harnessKey}.yaml`);
    fs.writeFileSync(
      aliasPath,
      `runner:\n  harness: opencode\n  model: base-model\n  ${harnessKey}: agy\n  ${modelKey}: review-model\n`,
      'utf8'
    );
    const aliased = resolveHarnessConfig({ customGlobalPath: aliasPath });
    assert.equal(aliased.harness, 'opencode');
    assert.equal(aliased.reviewHarness, 'agy');
    assert.equal(aliased.reviewModel, 'review-model');
  }

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('Harness Invocation: writes redacted diagnostic logs and fails closed on non-zero exit', async () => {
  const tmp = makeTmpDir('asdlc-hinv-');
  const logFile = path.join(tmp, 'runs', 'r1', 'T1.log');
  try {
    const okAdapter = {
      id: 'mock-ok',
      command: process.execPath,
      useStdin: true,
      buildArgs: () => [
        '-e',
        'let d=""; process.stdin.on("data", c => d += c); process.stdin.on("end", () => { console.log(JSON.stringify({ sessionId: "sess-123", result: "ghp_1234567890abcdef token sk-proj-secret123456" })); });',
      ],
    };

    const res = await invokeHarness({
      harness: 'agy',
      role: 'impl',
      model: 'test-model',
      prompt: 'do task',
      cwd: tmp,
      logPath: logFile,
      adapterOverride: okAdapter,
    });
    assert.equal(res.sessionId, 'sess-123');
    const logText = fs.readFileSync(logFile, 'utf8');
    assert.match(logText, /sessionId: sess-123/);
    assert.doesNotMatch(logText, /ghp_1234567890abcdef/);
    assert.doesNotMatch(logText, /sk-proj-secret123456/);
    assert.match(logText, /REDACTED/);

    const failAdapter = {
      id: 'mock-fail',
      command: process.execPath,
      useStdin: false,
      buildArgs: () => ['-e', 'console.error("boom"); process.exit(2);'],
    };
    await assert.rejects(
      () => invokeHarness({ harness: 'agy', prompt: 'x', cwd: tmp, adapterOverride: failAdapter }),
      (err) => err.code === 'HARNESS_FAILED' && /boom/.test(err.message)
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Harness Invocation: idle watchdog fails silently hung harness with HARNESS_STALLED', async () => {
  const tmp = makeTmpDir('asdlc-hinv-stall-');
  try {
    const silentAdapter = {
      id: 'mock-silent',
      command: process.execPath,
      useStdin: false,
      buildArgs: () => ['-e', 'setTimeout(() => {}, 30000)'],
    };
    await assert.rejects(
      () => invokeHarness({
        harness: 'agy',
        role: 'impl',
        prompt: 'x',
        cwd: tmp,
        adapterOverride: silentAdapter,
        timeoutMs: 5000,
        idleTimeoutMs: 250,
      }),
      (err) => err?.code === 'HARNESS_STALLED'
        && err.stallTimeoutMs === 250
        && /stalled after 250ms without progress/.test(err.message)
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildTaskPrompt: injects previous integration failure context for retry', () => {
  const prompt = buildTaskPrompt({
    slug: 'demo',
    task: { id: 'T1', title: 'Task 1', ac: ['AC1'], scope: ['src/a.js'] },
    worktreePath: '/tmp/wt',
    retryContext: {
      reason: 'integration_test_failed:exit_1',
      exitCode: 1,
      command: 'npm test',
      report: { format: 'tap', total: 2, failures: 1, errors: 0 },
      outputTail: 'not ok 1 - hint budget\nAssertionError: expected 51 to be <= 50',
    },
  });
  assert.match(prompt, /Previous attempt failed integration verification:/);
  assert.match(prompt, /integration_test_failed:exit_1/);
  assert.match(prompt, /not ok 1 - hint budget/);
  assert.match(prompt, /Do NOT weaken\/delete tests/);
});

test('Harness Executor: silent harness maps idle watchdog to stalled block reason', async () => {  const tmp = makeTmpDir('asdlc-exec-stall-');
  try {
    const silentAdapter = {
      id: 'mock-silent-exec',
      command: process.execPath,
      useStdin: false,
      buildArgs: () => ['-e', 'setTimeout(() => {}, 30000)'],
    };
    const executor = createHarnessExecutor({
      harness: 'opencode',
      repoRoot: tmp,
      slug: 'stall-demo',
      stallTimeoutMs: 200,
      adapterOverride: silentAdapter,
    });
    const res = await executor({
      task: { id: 'T1', title: 'Silent task', ac: ['AC1'], scope: ['src/**'] },
      worktreePath: tmp,
      baseSha: '',
      baseRef: 'HEAD',
      runId: 'stall-run',
      timeoutMs: 5000,
    });
    assert.equal(res.blocked, true);
    assert.equal(res.reason, 'stalled_200ms');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Harness Executor + DAG Runner: executes task via harness in worktree and writes .sdd/ state', async () => {
  const repo = makeTmpDir('asdlc-hexec-');
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });

    fs.mkdirSync(path.join(repo, 'src', 'pay'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'openspec', 'changes', 'h-demo', 'specs', 'pay'), { recursive: true });
    fs.mkdirSync(sddChangeDir(repo, 'h-demo'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'pay', 'init.js'), 'export const init = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'test', 'pay.test.js'), '// test\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'openspec', 'changes', 'h-demo', 'proposal.md'), '# P\n## Impact\n```yaml\npaths:\n  - src/pay/**\n  - test/pay.test.js\n```\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'openspec', 'changes', 'h-demo', 'specs', 'pay', 'spec.md'), '## Purpose\nPay\n## ADDED Requirements\n### Requirement: Pay\nSHALL pay.\n#### Scenario: S\n- **GIVEN** a\n- **WHEN** b\n- **THEN** c\n- [ ] AC1: pay works (test: test/pay.test.js)\n## Test Strategy\nUnit\n', 'utf8');
    const nativeTasksMd = '# Tasks: h-demo\n\n## 1. Pay (`specs/pay/spec.md`)\n- [ ] 1.1 [IMPL] Implement pay (AC1)\n';
    fs.writeFileSync(path.join(repo, 'openspec', 'changes', 'h-demo', 'tasks.md'), nativeTasksMd, 'utf8');
    fs.writeFileSync(path.join(sddChangeDir(repo, 'h-demo'), 'tasks.yaml'), 'version: 1\ntasks:\n  - id: T1\n    title: Impl pay\n    ac: [AC1]\n    scope: [src/pay/**]\n', 'utf8');
    assert.equal(resolveTasksYamlPath(repo, 'h-demo'), path.join(sddChangeDir(repo, 'h-demo'), 'tasks.yaml'));
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    const mockCommitAdapter = {
      id: 'mock-opencode',
      command: process.execPath,
      useStdin: true,
      buildArgs: () => [
        '-e',
        `const fs = require('fs'); const { execFileSync } = require('child_process');
         fs.writeFileSync('src/pay/done.js', 'export const ok = true;\\n');
         execFileSync('git', ['add', 'src/pay/done.js']);
         execFileSync('git', ['commit', '-m', 'feat: T1 via harness']);
         console.log(JSON.stringify({ sessionId: 'oc-sess-1' }));`,
      ],
    };

    const res = await runChangeDag('h-demo', {
      repoRoot: repo,
      concurrency: 1,
      executor: createHarnessExecutor({
        harness: 'opencode',
        repoRoot: repo,
        slug: 'h-demo',
        testCommandOverride: `${JSON.stringify(process.execPath)} -e "console.log('TAP version 13\\nok 1 - pass')"`,
        adapterOverride: mockCommitAdapter,
      }),
    });

    assert.equal(res.status, 'completed');
    assert.equal(res.state.tasks.T1.status, 'done');
    assert.ok(res.state.tasks.T1.reportDigest, 'green.recorded must bind reportDigest');
    assert.ok(res.state.tasks.T1.testCmdHash, 'green.recorded must bind testCmdHash');
    assert.ok(res.state.tasks.T1.testFileTreeHash, 'green.recorded must bind testFileTreeHash');
    assert.equal(fs.existsSync(ledgerPath(repo, 'h-demo')), true);
    assert.equal(fs.existsSync(dagStatePath(repo, 'h-demo')), true);
    // Verify openspec/changes/h-demo/tasks.md preserved native OpenSpec format & checked [x]
    const updatedTasksMd = fs.readFileSync(path.join(repo, 'openspec', 'changes', 'h-demo', 'tasks.md'), 'utf8');
    assert.match(updatedTasksMd, /## 1\. Pay/);
    assert.match(updatedTasksMd, /- \[x\] 1\.1 \[IMPL\] Implement pay \(AC1\)/);
    assert.doesNotMatch(updatedTasksMd, /READ-ONLY PROJECTION/);

    // Verify independent review session records credential (with planHash) and deduplicates same headSha
    const mockReviewAdapter = {
      id: 'mock-agy',
      command: process.execPath,
      useStdin: true,
      buildArgs: () => ['-e', 'console.log(JSON.stringify({ sessionId: "agy-rev-1", verdict: "APPROVE" }))'],
    };
    const rev1 = await invokeReviewSession({
      harness: 'agy',
      model: 'gemini-4-hydrogen',
      repoRoot: repo,
      slug: 'h-demo',
      runId: res.runId,
      integrationBranch: res.integrationBranch,
      adapterOverride: mockReviewAdapter,
    });
    assert.equal(rev1.skipped, false);
    assert.equal(rev1.verdict, 'APPROVE');
    assert.ok(rev1.planHash, 'review credential must bind planHash');

    const ledgerState = deriveState(loadLedger(repo, 'h-demo'));
    assert.equal(ledgerState.review.planHash, rev1.planHash);

    const rev2 = await invokeReviewSession({
      harness: 'agy',
      model: 'gemini-4-hydrogen',
      repoRoot: repo,
      slug: 'h-demo',
      runId: res.runId,
      integrationBranch: res.integrationBranch,
      adapterOverride: mockReviewAdapter,
    });
    assert.equal(rev2.skipped, true);

    // R2: dirty worktree before trusted test must block
    const dirtyExecutor = createHarnessExecutor({
      harness: 'opencode',
      repoRoot: repo,
      slug: 'h-demo',
      testCommandOverride: `${JSON.stringify(process.execPath)} -e "console.log('TAP version 13\\nok 1 - pass')"`,
      adapterOverride: {
        id: 'mock-dirty',
        command: process.execPath,
        useStdin: true,
        buildArgs: () => [
          '-e',
          `const fs = require('fs'); const { execFileSync } = require('child_process');
           fs.writeFileSync('src/pay/committed.js', 'export const c = 1;\\n');
           execFileSync('git', ['add', 'src/pay/committed.js']);
           execFileSync('git', ['commit', '-m', 'commit1']);
           fs.writeFileSync('src/pay/uncommitted.js', 'export const u = 2;\\n');`,
        ],
      },
    });
    const tmpWt = path.join(repo, '.asdlc', 'tmp-dirty-wt');
    execFileSync('git', ['worktree', 'add', '--detach', tmpWt, 'main'], { cwd: repo, stdio: 'ignore' });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmpWt, encoding: 'utf8' }).trim();
    const dirtyRes = await dirtyExecutor({
      task: { id: 'T1', title: 'Impl', ac: ['AC1'], scope: ['src/pay/**'] },
      worktreePath: tmpWt,
      baseSha,
      baseRef: 'main',
      runId: 'r-dirty',
    });
    assert.equal(dirtyRes.blocked, true);
    assert.equal(dirtyRes.reason, 'dirty_worktree_before_test');
    execFileSync('git', ['worktree', 'remove', '--force', tmpWt], { cwd: repo, stdio: 'ignore' });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Review Verdict & Security (B2 & Major 2): rejects false APPROVE, prompt echo, model injection, and parses JSONL', () => {
  // B2: negative mention before anchored Verdict line -> REQUEST_CHANGES (not APPROVE!)
  assert.equal(
    parseReviewVerdict({ text: 'This change is not ready. I cannot APPROVE it.\nVerdict: REQUEST_CHANGES' }),
    'REQUEST_CHANGES'
  );
  // B2: prompt echo -> null (REVIEW_UNPARSEABLE)
  assert.equal(parseReviewVerdict({ text: 'Respond with verdict: APPROVE or REQUEST_CHANGES' }), null);
  // B2: conflicting standalone lines -> null
  assert.equal(parseReviewVerdict({ text: 'APPROVE\nREQUEST_CHANGES' }), null);
  // Fenced JSON block at end of review (common LLM formatting) -> parsed
  assert.equal(
    parseReviewVerdict({
      text: '## Blocking findings\n1. issue\n\n```json\n{"verdict": "REQUEST_CHANGES"}\n```',
    }),
    'REQUEST_CHANGES'
  );
  // Inline code / markdown bold wrapped standalone verdict lines (e.g. agy output)
  assert.equal(parseReviewVerdict({ text: '### Verdict\n`verdict: APPROVE`\n' }), 'APPROVE');
  assert.equal(parseReviewVerdict({ text: '### Verdict\n**verdict: REQUEST_CHANGES**\n' }), 'REQUEST_CHANGES');
  // Strict verdict schema + repair prompt helper
  assert.deepEqual(REVIEW_VERDICT_SCHEMA.properties.verdict.enum, ['APPROVE', 'REQUEST_CHANGES']);
  const repairPrompt = buildReviewVerdictRepairPrompt('Looks solid overall.');
  assert.match(repairPrompt, /"enum":\["APPROVE","REQUEST_CHANGES"\]/);
  assert.match(repairPrompt, /Looks solid overall\./);
  assert.equal(
    parseReviewVerdict({ text: 'LGTM\n```json\n{"verdict": "APPROVE"}\n```' }),
    'APPROVE'
  );
  // Conflicting fenced verdicts still fail closed
  assert.equal(
    parseReviewVerdict({ text: '```json\n{"verdict": "APPROVE"}\n```\n```json\n{"verdict": "REQUEST_CHANGES"}\n```' }),
    null
  );

  // OpenCode NDJSON stream: assistant text lives in part.text, not top-level text.
  const opencodeStream = [
    JSON.stringify({ type: 'step_start', sessionID: 'ses_review_1', part: { type: 'step-start' } }),
    JSON.stringify({ type: 'tool_use', sessionID: 'ses_review_1', part: { type: 'tool', tool: 'read' } }),
    JSON.stringify({ type: 'text', sessionID: 'ses_review_1', part: { type: 'text', text: 'Intermediate narration.' } }),
    JSON.stringify({
      type: 'text',
      sessionID: 'ses_review_1',
      part: { type: 'text', text: '## Findings\n1. blocking issue\n\n```json\n{"verdict": "REQUEST_CHANGES"}\n```' },
    }),
    JSON.stringify({ type: 'step_finish', sessionID: 'ses_review_1', part: { type: 'step-finish' } }),
  ].join('\n');
  const parsedOpencode = parseJsonOutput(opencodeStream);
  assert.equal(parsedOpencode.sessionId, 'ses_review_1');
  assert.match(parsedOpencode.text, /blocking issue/);
  assert.equal(parseReviewVerdict(parsedOpencode), 'REQUEST_CHANGES');

  // Major 2: model injection guard
  assert.throws(() => validateModelName('glm-5.4 && calc.exe'), (err) => err.code === 'INVALID_MODEL');
  assert.equal(validateModelName('agent-plan/glm-5.4'), 'agent-plan/glm-5.4');

  // Minor: NDJSON / JSONL stream parsing
  const streamed = parseJsonOutput('{"type":"start","sessionId":"s-99"}\n{"type":"done","result":"ok"}');
  assert.equal(streamed.sessionId, 's-99');
  assert.equal(streamed.text, 'ok');
});

test('invokeReviewSession caps inline diff for large changes and exposes full diff file', async () => {
  const { execFileSync: run } = await import('node:child_process');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-review-big-'));
  try {
    run('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    run('git', ['config', 'user.name', 't'], { cwd: repo });
    run('git', ['config', 'user.email', 't@x'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n', 'utf8');
    run('git', ['add', 'base.txt'], { cwd: repo });
    run('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    run('git', ['checkout', '-q', '-b', 'int'], { cwd: repo });
    const line = 'y'.repeat(1000);
    const big = Array.from({ length: 1500 }, (_, i) => `${line}-${i}`).join('\n');
    fs.writeFileSync(path.join(repo, 'big.txt'), `${big}\n`, 'utf8');
    fs.writeFileSync(path.join(repo, 'package-lock.json'), `{"lock":"${line}"}\n`, 'utf8');
    run('git', ['add', '.'], { cwd: repo });
    run('git', ['commit', '-m', 'big'], { cwd: repo, stdio: 'ignore' });

    const capturePath = path.join(repo, 'capture.json');
    const adapter = {
      id: 'mock-big-review',
      command: process.execPath,
      useStdin: true,
      buildArgs: () => [
        '-e',
        `const fs = require('fs'); let d = '';
         process.stdin.on('data', (c) => d += c);
         process.stdin.on('end', () => {
           fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
             promptLen: d.length,
             diffFileSize: fs.statSync('.asdlc-review.diff').size,
             hasTruncatedNote: d.includes('Inline diff preview (truncated'),
             hasFullDiffPointer: d.includes('.asdlc-review.diff'),
           }));
           console.log(JSON.stringify({ sessionId: 'rev-big', verdict: 'APPROVE' }));
         });`,
      ],
    };

    const res = await invokeReviewSession({
      harness: 'opencode',
      model: 'm1',
      repoRoot: repo,
      slug: 'big-demo',
      runId: 'r-big',
      integrationBranch: 'int',
      baseRef: 'main',
      adapterOverride: adapter,
    });
    assert.equal(res.verdict, 'APPROVE');
    assert.notEqual(res.diffDigest, 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    const capture = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
    assert.ok(capture.diffFileSize > 1_000_000, `expected full diff file >1MB, got ${capture.diffFileSize}`);
    assert.ok(capture.promptLen < 200_000, `expected capped prompt, got ${capture.promptLen}`);
    assert.equal(capture.hasTruncatedNote, true);
    assert.equal(capture.hasFullDiffPointer, true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('invokeReviewSession diffs integration branch from merge-base, ignoring base-only commits', async () => {
  const { execFileSync: run } = await import('node:child_process');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-review-mergebase-'));
  try {
    run('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    run('git', ['config', 'user.name', 't'], { cwd: repo });
    run('git', ['config', 'user.email', 't@x'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n', 'utf8');
    run('git', ['add', 'base.txt'], { cwd: repo });
    run('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    run('git', ['checkout', '-q', '-b', 'int'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'feature.txt'), 'feature\n', 'utf8');
    run('git', ['add', 'feature.txt'], { cwd: repo });
    run('git', ['commit', '-m', 'feat: int change'], { cwd: repo, stdio: 'ignore' });

    // Base branch advances independently after the integration branch was cut.
    run('git', ['checkout', '-q', 'main'], { cwd: repo });
    fs.mkdirSync(path.join(repo, '.sdd'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.sdd', 'policy.yaml'), 'version: 1\n', 'utf8');
    run('git', ['add', '.sdd/policy.yaml'], { cwd: repo });
    run('git', ['commit', '-m', 'chore: base-only policy'], { cwd: repo, stdio: 'ignore' });

    const capturePath = path.join(repo, 'captured-diff.txt');
    const adapter = {
      id: 'mock-mergebase-review',
      command: process.execPath,
      useStdin: true,
      buildArgs: () => [
        '-e',
        `const fs = require('fs'); let d = '';
         process.stdin.on('data', (c) => d += c);
         process.stdin.on('end', () => {
           fs.writeFileSync(${JSON.stringify(capturePath)}, fs.readFileSync('.asdlc-review.diff', 'utf8'));
           console.log(JSON.stringify({ sessionId: 'rev-mb', verdict: 'APPROVE' }));
         });`,
      ],
    };
    const res = await invokeReviewSession({
      harness: 'opencode',
      model: 'm1',
      repoRoot: repo,
      slug: 'mb-demo',
      runId: 'r-mb',
      integrationBranch: 'int',
      baseRef: 'main',
      adapterOverride: adapter,
    });
    assert.equal(res.verdict, 'APPROVE');
    const diff = fs.readFileSync(capturePath, 'utf8');
    assert.match(diff, /feature\.txt/);
    assert.doesNotMatch(diff, /\.sdd\/policy\.yaml/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Harness Probe: probeHarnessSync passes for real binary and fails for missing binary', () => {
  const passRes = probeHarnessSync('agy', {
    adapterOverride: { id: 'mock-bin', command: process.execPath, probeArgs: ['--version'] },
  });
  assert.equal(passRes.ok, true);
  assert.match(passRes.version, /^v\d+/);

  const failRes = probeHarnessSync('agy', {
    adapterOverride: { id: 'missing-bin', command: 'no-such-harness-binary-xyz-999', probeArgs: ['--version'] },
  });
  assert.equal(failRes.ok, false);
  assert.ok(failRes.error);
});

test('buildScopeContextDigest extracts files and top-level exports, ignoring node_modules', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-scope-digest-'));
  try {
    fs.mkdirSync(path.join(dir, 'src', 'table'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src', 'table', 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src', 'table', 'view.ts'),
      'export interface TableProps { id: string }\nexport function renderTable() {}\nexport const MAX_SEATS = 4;\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'table', 'node_modules', 'pkg', 'index.js'),
      'export const IGNORED = true;\n',
      'utf8'
    );
    const lines = buildScopeContextDigest(dir, ['src/table/**']);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^src\/table\/view\.ts \(TableProps, renderTable, MAX_SEATS\)$/);

    const prompt = buildTaskPrompt({
      slug: 'demo',
      task: { id: 'T1', title: 'Table', ac: ['AC1'], scope: ['src/table/**'] },
      worktreePath: dir,
    });
    assert.match(prompt, /Existing Scope Context \(files & exports\):/);
    assert.match(prompt, /renderTable/);

    // Traversal and sibling-prefix paths must be rejected (Major 2 regression)
    const sibling = `${dir}-evil`;
    fs.mkdirSync(sibling, { recursive: true });
    try {
      fs.writeFileSync(path.join(sibling, 'secret.ts'), 'export const SECRET = 1;\n', 'utf8');
      const evilLines = buildScopeContextDigest(dir, [`../${path.basename(sibling)}/**`, '../../etc/**']);
      assert.deepEqual(evilLines, []);
    } finally {
      fs.rmSync(sibling, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
