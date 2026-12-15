import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  parseImpactPaths,
  validateImpactEnvelope,
  parseTasksYaml,
  validateTasksDag,
  renderTasksMdProjection,
} from '../src/run/tasks-schema.js';
import {
  appendEvent,
  loadLedger,
  deriveState,
  reconcileWithGit,
  computeReadySet,
  ledgerPath,
} from '../src/run/ledger.js';
import { resolveRunnerMode } from '../src/lib/config.js';
import { parseTaskItems, checkTaskEvidence } from '../src/lib/tdd.js';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('M1 Impact Envelope: parses YAML block and rejects broad globs, missing parent dirs, and out-of-envelope tests', () => {
  const tmp = makeTmpDir('asdlc-impact-');
  try {
    fs.mkdirSync(path.join(tmp, 'src', 'payments'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'test', 'payments'), { recursive: true });

    const proposal = `
# Proposal
## Impact
This touches the payments module and its unit tests.
\`\`\`yaml
paths:
  - src/payments/**
  - test/payments/**
\`\`\`
`;
    const parsed = parseImpactPaths(proposal);
    assert.equal(parsed.found, true);
    assert.equal(parsed.error, null);
    assert.deepEqual(parsed.paths, ['src/payments/**', 'test/payments/**']);

    const okRes = validateImpactEnvelope(parsed.paths, {
      repoRoot: tmp,
      specTestPaths: ['test/payments/checkout.test.js'],
    });
    assert.equal(okRes.ok, true);

    for (const broad of ['src/**', 'src/**/', 'src/*', 'src/**/*', 'src/*/**', 'test/**']) {
      const broadRes = validateImpactEnvelope([broad], { repoRoot: tmp });
      assert.equal(broadRes.ok, false, `Expected '${broad}' to be rejected as too broad`);
      assert.match(broadRes.errors.join('; '), /too broad/);
    }

    const braceRes = validateImpactEnvelope(['{src,test}/**'], { repoRoot: tmp });
    assert.equal(braceRes.ok, false);
    assert.match(braceRes.errors.join('; '), /brace expansion/);

    const missingParentRes = validateImpactEnvelope(['nonexistent_dir/sub/**'], { repoRoot: tmp });
    assert.equal(missingParentRes.ok, false);
    assert.match(missingParentRes.errors.join('; '), /existing parent directory/);

    // Greenfield repo (only openspec/ and dot-dirs) must allow new top-level packages/docs/test paths
    const greenTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-greenfield-env-'));
    try {
      fs.mkdirSync(path.join(greenTmp, 'openspec'), { recursive: true });
      fs.mkdirSync(path.join(greenTmp, '.git'), { recursive: true });
      const greenRes = validateImpactEnvelope(
        ['packages/rules/package.json', 'docs/milestones/m1-handoff.md', 'test/repo-layout.test.mjs'],
        { repoRoot: greenTmp, specTestPaths: ['test/repo-layout.test.mjs'] }
      );
      assert.equal(greenRes.ok, true, `Expected greenfield Impact paths to pass, got: ${greenRes.errors.join('; ')}`);
    } finally {
      fs.rmSync(greenTmp, { recursive: true, force: true });
    }

    const outOfEnvTest = validateImpactEnvelope(parsed.paths, {
      repoRoot: tmp,
      specTestPaths: ['test/auth/login.test.js'],
    });
    assert.equal(outOfEnvTest.ok, false);
    assert.match(outOfEnvTest.errors.join('; '), /outside the declared Impact envelope/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M1 tasks.yaml DAG: validates cycles, AC coverage, scope containment, and forbids tokenBudget', () => {
  const badTokenYaml = `
version: 1
tasks:
  - id: T1
    ac: [AC1]
    scope: [src/a.js]
    tokenBudget: 5000
`;
  const badToken = parseTasksYaml(badTokenYaml);
  assert.equal(badToken.ok, false);
  assert.match(badToken.errors.join('; '), /tokenBudget/);

  const cyclicYaml = `
version: 1
tasks:
  - id: T1
    dependsOn: [T2]
    ac: [AC1]
    scope: [src/payments/a.js]
  - id: T2
    dependsOn: [T1]
    ac: [AC2]
    scope: [src/payments/b.js]
`;
  const parsedCycle = parseTasksYaml(cyclicYaml);
  assert.equal(parsedCycle.ok, true);
  const cycleCheck = validateTasksDag(parsedCycle.doc, {
    specAcs: ['AC1', 'AC2'],
    impactPaths: ['src/payments/**'],
  });
  assert.equal(cycleCheck.ok, false);
  assert.match(cycleCheck.errors.join('; '), /cycle/i);

  const validYaml = `
version: 1
tasks:
  - id: T2
    title: Build service
    dependsOn: [T1]
    ac: [AC2]
    scope: [src/payments/service.js]
  - id: T1
    title: Build types
    ac: [AC1]
    scope: [src/payments/types.js]
`;
  const parsedValid = parseTasksYaml(validYaml);
  const validCheck = validateTasksDag(parsedValid.doc, {
    specAcs: ['AC1', 'AC2'],
    impactPaths: ['src/payments/**'],
  });
  assert.equal(validCheck.ok, true);
  assert.deepEqual(validCheck.order, ['T1', 'T2']);

  // Uncovered AC or fabricated AC fails
  const uncovered = validateTasksDag(parsedValid.doc, {
    specAcs: ['AC1', 'AC2', 'AC3'],
    impactPaths: ['src/payments/**'],
  });
  assert.equal(uncovered.ok, false);
  assert.match(uncovered.errors.join('; '), /AC3/);

  // Scope exceeding envelope fails
  const outScope = validateTasksDag(parsedValid.doc, {
    specAcs: ['AC1', 'AC2'],
    impactPaths: ['src/other/**'],
  });
  assert.equal(outScope.ok, false);
  assert.match(outScope.errors.join('; '), /exceeds Impact envelope/);
});

test('M1 Ledger: hash-chained JSONL is fail-closed on tamper and reconciles missing Git commits', () => {
  const tmp = makeTmpDir('asdlc-ledger-');
  try {
    execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmp, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmp, 'README.md'), 'init\n');
    execFileSync('git', ['add', '.'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmp, stdio: 'ignore' });
    const realSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmp, encoding: 'utf8' }).trim();

    const tasksDoc = {
      version: 1,
      tasks: [
        { id: 'T1', title: 'Task 1', dependsOn: [], ac: ['AC1'], scope: ['src/a.js'] },
        { id: 'T2', title: 'Task 2', dependsOn: ['T1'], ac: ['AC2'], scope: ['src/b.js'] },
      ],
    };

    appendEvent(tmp, 'chg-1', { runId: 'r1', type: 'run.started', payload: { concurrency: 1 } });
    appendEvent(tmp, 'chg-1', { runId: 'r1', type: 'task.started', taskId: 'T1', payload: { workerId: 'w0' } });
    appendEvent(tmp, 'chg-1', { runId: 'r1', type: 'red.recorded', taskId: 'T1', payload: { commitSha: realSha } });
    appendEvent(tmp, 'chg-1', { runId: 'r1', type: 'green.recorded', taskId: 'T1', payload: { commitSha: realSha } });
    appendEvent(tmp, 'chg-1', { runId: 'r1', type: 'merged', taskId: 'T1', payload: { mergeCommit: realSha } });

    const events = loadLedger(tmp, 'chg-1');
    assert.equal(events.length, 5);

    const state = deriveState(events, tasksDoc);
    assert.equal(state.tasks.T1.status, 'done');
    assert.equal(state.tasks.T2.status, 'pending');
    const ready = computeReadySet(state, tasksDoc);
    assert.deepEqual(ready.ready, ['T2']);

    // Projection compatibility with legacy tdd.js consumers
    const md = renderTasksMdProjection('chg-1', tasksDoc, state);
    assert.match(md, /READ-ONLY PROJECTION/);
    assert.equal(parseTaskItems(md).length, 2);
    assert.equal(checkTaskEvidence(md).ok, true);

    // Git reconciliation downgrades phantom commit
    appendEvent(tmp, 'chg-1', { runId: 'r1', type: 'task.started', taskId: 'T2', payload: { workerId: 'w0' } });
    appendEvent(tmp, 'chg-1', { runId: 'r1', type: 'merged', taskId: 'T2', payload: { mergeCommit: '0000000000000000000000000000000000000000' } });
    const state2 = deriveState(loadLedger(tmp, 'chg-1'), tasksDoc);
    const rec = reconcileWithGit(state2, tmp);
    assert.deepEqual(rec.downgraded, ['T2']);
    assert.equal(state2.tasks.T2.status, 'pending');

    // Tampering ledger fails closed
    const lp = ledgerPath(tmp, 'chg-1');
    const tampered = fs.readFileSync(lp, 'utf8').replace('"workerId":"w0"', '"workerId":"w9"');
    fs.writeFileSync(lp, tampered, 'utf8');
    assert.throws(() => loadLedger(tmp, 'chg-1'), (err) => err.code === 'LEDGER_TAMPERED');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M4 Config: resolveRunnerMode enforces L0/L1 vs L2/L3/low-confidence matrix', () => {
  assert.equal(resolveRunnerMode({ cliMode: 'goal', riskLevel: 'L0' }), 'goal');
  assert.equal(resolveRunnerMode({ cliMode: 'goal', riskLevel: 'L1', confidence: 'high' }), 'goal');
  assert.equal(resolveRunnerMode({ riskLevel: 'L2' }), 'guided');

  assert.throws(
    () => resolveRunnerMode({ cliMode: 'goal', riskLevel: 'L2' }),
    (err) => err.code === 'ILLEGAL_RUNNER_MODE'
  );
  assert.throws(
    () => resolveRunnerMode({ cliMode: 'goal', riskLevel: 'L3' }),
    (err) => err.code === 'ILLEGAL_RUNNER_MODE'
  );
  assert.throws(
    () => resolveRunnerMode({ cliMode: 'goal', riskLevel: 'L1', confidence: 'low' }),
    (err) => err.code === 'ILLEGAL_RUNNER_MODE'
  );
  assert.throws(
    () => resolveRunnerMode({ cliMode: 'goal', riskLevel: null }),
    (err) => err.code === 'ILLEGAL_RUNNER_MODE'
  );
  assert.throws(
    () => resolveRunnerMode({ cliMode: 'goal', riskLevel: 'L1', mandatoryHumanReview: true }),
    (err) => err.code === 'ILLEGAL_RUNNER_MODE'
  );
  // Global/config `goal` safely enforces `guided` when change is ineligible instead of blocking apply
  assert.equal(resolveRunnerMode({ globalConfig: { runner: { mode: 'goal' } }, riskLevel: 'L1', confidence: 'low' }), 'guided');
  assert.equal(resolveRunnerMode({ globalConfig: { runner: { mode: 'goal' } }, riskLevel: 'L2' }), 'guided');
});
