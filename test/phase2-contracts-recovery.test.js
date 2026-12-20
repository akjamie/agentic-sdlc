import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  validateOpenSpecMeta,
  validatePolicyObject,
  validateIntakeIndex,
  validateReviewCredential,
  validateChangeContracts,
  repairChangeState,
} from '../src/lib/contracts.js';
import { loadPolicy } from '../src/lib/policy.js';
import { appendEvent, loadLedger, deriveState, computeEventHash, GENESIS_HASH } from '../src/run/ledger.js';
import { parseTasksYaml } from '../src/run/tasks-schema.js';

function gitExec(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepo(prefix = 'asdlc-phase2-') {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  gitExec(['init', '-q', '-b', 'main'], repo);
  gitExec(['config', 'user.name', 't'], repo);
  gitExec(['config', 'user.email', 't@x'], repo);
  fs.mkdirSync(path.join(repo, 'openspec', 'changes'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n', 'utf8');
  gitExec(['add', '.'], repo);
  gitExec(['commit', '-q', '-m', 'init'], repo);
  return repo;
}

test('Phase2 schema contracts validate metadata/policy/intake/review and reject malformed inputs', () => {
  assert.equal(validateOpenSpecMeta({ schema: 'agentic-repo-change', level: 'L1', status: 'ready_for_impl', workflowMode: 'single-pr' }).ok, true);
  assert.equal(validateOpenSpecMeta({ level: 'L9' }).ok, false);
  assert.equal(validateOpenSpecMeta({ workflowMode: 'auto' }).ok, false);
  assert.equal(validateOpenSpecMeta({ status: 'unknown' }).ok, false);

  assert.equal(validatePolicyObject({ test: { runner: 'node --test', allow_unstructured: true }, runner: { mode: 'goal', integration_every: 1 } }).ok, true);
  assert.equal(validatePolicyObject({ test: { runner: '' } }).ok, false);
  assert.equal(validatePolicyObject({ runner: { mode: 'fast' } }).ok, false);
  assert.equal(validatePolicyObject({ runner: { integration_every: -1 } }).ok, false);

  assert.equal(validateIntakeIndex({ version: 1, changeId: 'x', files: [], issues: [{ id: '6', provider: 'github', status: 'fetched', sha256: 'a'.repeat(64) }] }).ok, true);
  assert.equal(validateIntakeIndex({ issues: [{ id: '6', provider: 'generic', status: 'fetched' }] }).ok, false);
  assert.equal(validateIntakeIndex({ issues: [{ id: '6', provider: 'github', status: 'weird' }] }).ok, false);

  assert.equal(validateReviewCredential({ headSha: 'abc1234', verdict: 'APPROVE', diffDigest: `sha256:${'b'.repeat(64)}` }).ok, true);
  assert.equal(validateReviewCredential({ headSha: '', verdict: 'MAYBE' }).ok, false);
});

test('Phase2 policy loader fails closed on invalid .sdd/policy.yaml and preserves valid defaults', () => {
  const repo = initRepo();
  try {
    assert.equal(loadPolicy(repo).web_search, 'allow');
    fs.mkdirSync(path.join(repo, '.sdd'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.sdd', 'policy.yaml'), 'version: 1\ntest:\n  runner: npm run test:unit\nrunner:\n  integration_every: 1\n', 'utf8');
    assert.equal(loadPolicy(repo).test.runner, 'npm run test:unit');
    fs.writeFileSync(path.join(repo, '.sdd', 'policy.yaml'), 'version: 1\nrunner:\n  mode: turbo\n', 'utf8');
    assert.throws(() => loadPolicy(repo), (err) => err?.code === 'POLICY_INVALID');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Phase2 ledger rejects unsupported schema versions and invalid review credentials', () => {
  const repo = initRepo();
  try {
    const slug = 'ledger-contract';
    appendEvent(repo, slug, { runId: 'r1', type: 'run.started', payload: { concurrency: 1, mode: 'goal' } });
    const events = loadLedger(repo, slug);
    assert.equal(events.length, 1);

    assert.throws(() => appendEvent(repo, slug, {
      runId: 'r1',
      type: 'review.recorded',
      payload: { headSha: '', verdict: 'APPROVE' },
    }), (err) => err?.code === 'LEDGER_SCHEMA_INVALID');

    // Craft a hash-valid v2 event to ensure schema version validation is triggered.
    const p = path.join(repo, '.sdd', 'changes', slug, 'runner-events.jsonl');
    const last = events[events.length - 1];
    const body = {
      v: 2,
      seq: 2,
      ts: new Date().toISOString(),
      runId: 'r1',
      type: 'run.finished',
      taskId: null,
      payload: { status: 'completed' },
      prevHash: last.hash,
    };
    const rec = { ...body, hash: computeEventHash(body) };
    fs.appendFileSync(p, `${JSON.stringify(rec)}\n`, 'utf8');
    assert.throws(() => loadLedger(repo, slug), (err) => err?.code === 'LEDGER_SCHEMA_INVALID');

    // Unknown type with valid hash chain also rejected.
    const repo2 = initRepo('asdlc-phase2-ledger2-');
    try {
      const p2 = path.join(repo2, '.sdd', 'changes', slug, 'runner-events.jsonl');
      fs.mkdirSync(path.dirname(p2), { recursive: true });
      const b2 = {
        v: 1, seq: 1, ts: new Date().toISOString(), runId: 'r1', type: 'mystery.event', taskId: null, payload: {}, prevHash: GENESIS_HASH,
      };
      fs.writeFileSync(p2, `${JSON.stringify({ ...b2, hash: computeEventHash(b2) })}\n`, 'utf8');
      assert.throws(() => loadLedger(repo2, slug), (err) => err?.code === 'LEDGER_SCHEMA_INVALID');
    } finally {
      fs.rmSync(repo2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Phase2 deterministic recovery repairs tasks.md drift and validates resumable phase checkpoints', () => {
  const repo = initRepo();
  try {
    const slug = 'phase-recovery';
    const cdir = path.join(repo, 'openspec', 'changes', slug);
    const sddDir = path.join(repo, '.sdd', 'changes', slug);
    fs.mkdirSync(cdir, { recursive: true });
    fs.mkdirSync(sddDir, { recursive: true });
    fs.writeFileSync(path.join(repo, 'src.js'), 'export const ok = true;\n', 'utf8');
    gitExec(['add', 'src.js'], repo);
    gitExec(['commit', '-q', '-m', 'feat: impl'], repo);
    const sha = gitExec(['rev-parse', 'HEAD'], repo);

    fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'schema: agentic-repo-change\nlevel: L1\nworkflowMode: single-pr\nstatus: ready_for_impl\n', 'utf8');
    fs.writeFileSync(path.join(cdir, 'tasks.md'), '# Tasks\n- [ ] T1\n', 'utf8');
    fs.writeFileSync(path.join(sddDir, 'tasks.yaml'), 'version: 1\ntasks:\n  - id: T1\n    title: Task 1\n    ac: [AC1]\n    scope: [src.js]\n', 'utf8');
    fs.mkdirSync(path.join(cdir, 'intake'), { recursive: true });
    fs.writeFileSync(path.join(cdir, 'intake', 'index.yaml'), 'version: 1\nchangeId: phase-recovery\nfiles: []\nissues:\n  - id: "6"\n    provider: github\n    status: fetched\n', 'utf8');

    appendEvent(repo, slug, { runId: 'r1', type: 'run.started', payload: { concurrency: 1, mode: 'goal' } });
    appendEvent(repo, slug, { runId: 'r1', type: 'plan.snapshot', payload: { planHash: 'sha256:' + '1'.repeat(64) } });
    appendEvent(repo, slug, { runId: 'r1', type: 'task.started', taskId: 'T1', payload: {} });
    appendEvent(repo, slug, { runId: 'r1', type: 'red.recorded', taskId: 'T1', payload: { commitSha: sha } });
    appendEvent(repo, slug, { runId: 'r1', type: 'green.recorded', taskId: 'T1', payload: { commitSha: sha, reportDigest: 'sha256:' + '2'.repeat(64), testCmdHash: 'sha256:' + '3'.repeat(64) } });
    appendEvent(repo, slug, { runId: 'r1', type: 'merged', taskId: 'T1', payload: { mergeCommit: sha } });
    appendEvent(repo, slug, { runId: 'r1', type: 'run.finished', payload: { status: 'completed' } });
    appendEvent(repo, slug, { runId: 'r1', type: 'review.recorded', payload: { headSha: sha, verdict: 'APPROVE', diffDigest: 'sha256:' + '4'.repeat(64) } });
    appendEvent(repo, slug, { runId: 'r1', type: 'phase.recorded', payload: { phase: 'pr_pending' } });

    const tasksDoc = parseTasksYaml(fs.readFileSync(path.join(sddDir, 'tasks.yaml'), 'utf8')).doc;
    const stateBefore = deriveState(loadLedger(repo, slug), tasksDoc);
    assert.equal(stateBefore.phase, 'pr_pending');
    assert.equal(stateBefore.tasks.T1.status, 'done');

    const reportBefore = validateChangeContracts({ repoRoot: repo, slug });
    assert.equal(reportBefore.ok, false);
    assert.ok(reportBefore.errors.some((e) => e.code === 'TASKS_MD_OUT_OF_SYNC'));

    const repaired = repairChangeState({ repoRoot: repo, slug });
    assert.ok(repaired.repaired.includes('tasks.md(sync-checkboxes)'));
    const tasksMd = fs.readFileSync(path.join(cdir, 'tasks.md'), 'utf8');
    assert.match(tasksMd, /- \[x\] T1/);
    const reportAfter = validateChangeContracts({ repoRoot: repo, slug });
    assert.equal(reportAfter.ok, true, reportAfter.errors.map((e) => `${e.name}:${e.detail}`).join(' | '));

    appendEvent(repo, slug, { runId: 'r1', type: 'phase.recorded', payload: { phase: 'pr_created' } });
    assert.equal(deriveState(loadLedger(repo, slug), tasksDoc).phase, 'pr_created');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
