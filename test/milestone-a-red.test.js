/**
 * v1.13.0 Milestone A — first batch of RED tests (written before implementation).
 *
 * Frozen decisions these tests encode:
 *  - PR_FETCH_FAILED and NO_HUMAN_REPLY are distinct error codes with distinct exit codes.
 *  - A partially failed fetch (graphql ok / pr view failed, or vice versa) counts as a full failure.
 *  - Reply/resolve mutation failure must fail fast (never print "replied & resolved").
 *  - `new --from-pr` is READ-ONLY on the remote when nobody replied (no nudge comment, no @mention).
 *  - ForgeAdapter contract is platform-neutral so GitLabAdapter (Milestone B) reuses the same suite.
 *  - Reaching the 100-thread cap emits a warning instead of silently truncating.
 *
 * Seams proposed here (implementation may adjust names, but the behaviour must hold):
 *  - src/lib/forge/index.js        -> createForgeAdapter({ platform, exec })
 *  - applyGuard(opts.forge)        -> inject an adapter (overrides direct gh calls)
 *  - src/commands/new.js           -> syncSpecFromPr(changeId, { repoRoot, fromPr, prContext, forge })
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const FORGE_METHODS = ['fetchThreads', 'replyThread', 'resolveThread', 'addLabel', 'postComment', 'markReady'];

function makeRepo(prefix) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  return repo;
}

function commitAll(repo, msg = 'init') {
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', msg], { cwd: repo, stdio: 'ignore' });
}

function seedImplChange(repo, slug) {
  const cdir = path.join(repo, 'openspec', 'changes', slug);
  fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
  fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'schema: agentic-repo-change\nlevel: L1\nstatus: ready_for_impl\n');
  fs.writeFileSync(path.join(cdir, 'tasks.md'), '- [x] 1.1 Done\n');
  commitAll(repo);
  return cdir;
}

function seedSpecChange(repo, slug, clarifications) {
  const cdir = path.join(repo, 'openspec', 'changes', slug);
  fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
  fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'schema: agentic-repo-change\nlevel: L2\nstatus: draft\n');
  fs.writeFileSync(path.join(cdir, 'clarifications.md'), clarifications);
  commitAll(repo);
  return cdir;
}

async function silenced(fn) {
  const o = process.stdout.write;
  const e = process.stderr.write;
  let out = '';
  try {
    process.stdout.write = (c) => { out += c; return true; };
    process.stderr.write = (c) => { out += c; return true; };
    const value = await fn();
    return { value, out };
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
}

const failingExec = () => ({ status: 1, stdout: '', stderr: 'boom' });

// ---------------------------------------------------------------------------
// Pillar 0 / apply --from-pr
// ---------------------------------------------------------------------------

test('P0-1 apply --from-pr: fetch failure blocks with PR_FETCH_FAILED instead of triaging an empty PR', async () => {
  const { applyGuard } = await import('../src/commands/apply.js');
  const repo = makeRepo('asdlc-ma-fetch-');
  seedImplChange(repo, 'fix-pr'); // no `origin` remote -> every gh call fails

  let err;
  await silenced(() => {
    try {
      applyGuard('fix-pr', { repoRoot: repo, protectedBranch: 'main', fromPr: '44', json: true });
    } catch (e) {
      err = e;
    }
  });
  assert.ok(err, 'must throw, not continue with 0 comments');
  assert.equal(err.code, 'PR_FETCH_FAILED');
  assert.notEqual(err.exitCode, 0);
});

test('P0-2 apply --resolve-thread: reply/resolve mutation failure fails fast and never reports success', async () => {
  const { applyGuard } = await import('../src/commands/apply.js');
  const { createForgeAdapter } = await import('../src/lib/forge/index.js');
  const repo = makeRepo('asdlc-ma-resolve-');
  seedImplChange(repo, 'fix-pr');

  const prContext = {
    reviewDecision: 'COMMENTED',
    reviewThreads: [{
      id: 'PRRT_1',
      isResolved: false,
      path: 'src/app.js',
      line: 3,
      comments: { nodes: [{ author: { login: 'reviewer' }, body: 'Please fix null check' }] },
    }],
  };

  let err;
  const { out } = await silenced(() => {
    try {
      applyGuard('fix-pr', {
        repoRoot: repo,
        protectedBranch: 'main',
        fromPr: '44',
        prContext,
        forge: createForgeAdapter({ platform: 'github', exec: failingExec }),
        resolveThread: 'PRRT_1',
        reply: 'null check added',
      });
    } catch (e) {
      err = e;
    }
  });
  assert.ok(err, 'must throw when the forge rejects the mutation');
  assert.equal(err.code, 'FORGE_MUTATION_FAILED');
  assert.doesNotMatch(out, /replied & resolved/);
});

// ---------------------------------------------------------------------------
// Pillar 1 / new --from-pr (spec phase, read-only)
// ---------------------------------------------------------------------------

test('P1-1 new --from-pr: unanswered [OPEN] question => NO_HUMAN_REPLY, stays [OPEN], zero remote writes', async () => {
  const { syncSpecFromPr } = await import('../src/commands/new.js');
  const repo = makeRepo('asdlc-ma-noreply-');
  const cdir = seedSpecChange(repo, 'feat-refund', '## Open questions\n- [OPEN] Q1: refund window 7 or 14 days?\n');

  const writes = [];
  const forge = Object.fromEntries(FORGE_METHODS.map((m) => [m, (...a) => { writes.push(m); return {}; }]));
  forge.fetchThreads = () => ({
    reviewDecision: null,
    warnings: [],
    // only the bot's own question, nobody answered
    threads: [{
      id: 'T1',
      isResolved: false,
      comments: [{ author: { login: 'asdlc-bot[bot]' }, body: 'Q1: refund window 7 or 14 days?' }],
    }],
  });

  let err;
  const { out } = await silenced(async () => {
    try {
      await syncSpecFromPr('feat-refund', { repoRoot: repo, fromPr: '7', forge });
    } catch (e) {
      err = e;
    }
  });

  assert.ok(err, 'must exit non-zero');
  assert.equal(err.code, 'NO_HUMAN_REPLY');
  assert.notEqual(err.exitCode, 0);
  assert.match(out + String(err.detail ?? '') + err.message, /Q1/, 'prints the pending question list locally');
  assert.match(fs.readFileSync(path.join(cdir, 'clarifications.md'), 'utf8'), /\[OPEN\]/);
  const remoteWrites = writes.filter((m) => m !== 'fetchThreads');
  assert.deepEqual(remoteWrites, [], 'read-only: no nudge comment, no label flip, no markReady');
});

test('P1-2 new --from-pr: fetch failure => PR_FETCH_FAILED, with an exit code distinct from NO_HUMAN_REPLY', async () => {
  const { syncSpecFromPr } = await import('../src/commands/new.js');
  const repo = makeRepo('asdlc-ma-fetchfail-');
  seedSpecChange(repo, 'feat-refund', '## Open questions\n- [OPEN] Q1: refund window?\n');

  const forge = {
    fetchThreads: () => {
      const e = new Error('gh failed');
      e.code = 'PR_FETCH_FAILED';
      throw e;
    },
  };

  let fetchErr;
  await silenced(async () => {
    try {
      await syncSpecFromPr('feat-refund', { repoRoot: repo, fromPr: '7', forge });
    } catch (e) {
      fetchErr = e;
    }
  });
  assert.ok(fetchErr);
  assert.equal(fetchErr.code, 'PR_FETCH_FAILED');

  // distinct exit codes so an agent can decide: wait (NO_HUMAN_REPLY) vs retry (PR_FETCH_FAILED)
  const { AsdlcError } = await import('../src/lib/errors.js');
  const noReplyForge = {
    fetchThreads: () => ({ reviewDecision: null, warnings: [], threads: [] }),
  };
  let noReplyErr;
  await silenced(async () => {
    try {
      await syncSpecFromPr('feat-refund', { repoRoot: repo, fromPr: '7', forge: noReplyForge });
    } catch (e) {
      noReplyErr = e;
    }
  });
  assert.ok(noReplyErr instanceof AsdlcError);
  assert.equal(noReplyErr.code, 'NO_HUMAN_REPLY');
  assert.notEqual(noReplyErr.exitCode, fetchErr.exitCode ?? 1);
});

test('P1-3 new --from-pr: refuses to rewrite an already approved spec (SPEC_ALREADY_APPROVED)', async () => {
  const { syncSpecFromPr } = await import('../src/commands/new.js');
  const repo = makeRepo('asdlc-ma-approved-');
  const cdir = seedSpecChange(repo, 'feat-refund', '## Settled decisions\n- Q1: 14 days\n');
  fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'schema: agentic-repo-change\nlevel: L2\nstatus: ready_for_impl\n');
  commitAll(repo, 'approve');

  let err;
  await silenced(async () => {
    try {
      await syncSpecFromPr('feat-refund', {
        repoRoot: repo,
        fromPr: '7',
        forge: { fetchThreads: () => ({ threads: [], warnings: [] }) },
      });
    } catch (e) {
      err = e;
    }
  });
  assert.ok(err);
  assert.equal(err.code, 'SPEC_ALREADY_APPROVED');
});

// ---------------------------------------------------------------------------
// ForgeAdapter contract (platform-neutral; GitLabAdapter reuses this in Milestone B)
// ---------------------------------------------------------------------------

export function runForgeContract(label, makeAdapter) {
  test(`ForgeAdapter contract [${label}]: exposes the six forge operations`, async () => {
    const { createForgeAdapter } = await import('../src/lib/forge/index.js');
    const real = createForgeAdapter({ platform: 'github', exec: () => ({ status: 0, stdout: '{}', stderr: '' }) });
    for (const m of FORGE_METHODS) assert.equal(typeof real[m], 'function', `missing ${m}`);
  });

  test(`ForgeAdapter contract [${label}]: any fetch failure (even partial) throws PR_FETCH_FAILED`, async () => {
    const adapter = makeAdapter({ exec: failingExec });
    await assert.rejects(async () => adapter.fetchThreads({ pr: 7 }), (e) => e.code === 'PR_FETCH_FAILED');

    // first call ok, second fails => still a failure (no degrading to partial data)
    let n = 0;
    const partial = makeAdapter({
      exec: () => (n++ === 0 ? { status: 0, stdout: '{"data":{}}', stderr: '' } : { status: 1, stdout: '', stderr: 'boom' }),
    });
    await assert.rejects(async () => partial.fetchThreads({ pr: 7 }), (e) => e.code === 'PR_FETCH_FAILED');
  });

  test(`ForgeAdapter contract [${label}]: reply/resolve failures throw FORGE_MUTATION_FAILED`, async () => {
    const adapter = makeAdapter({ exec: failingExec });
    await assert.rejects(async () => adapter.replyThread({ pr: 7, threadId: 'T1', body: 'x' }), (e) => e.code === 'FORGE_MUTATION_FAILED');
    await assert.rejects(async () => adapter.resolveThread({ pr: 7, threadId: 'T1' }), (e) => e.code === 'FORGE_MUTATION_FAILED');
  });

  test(`ForgeAdapter contract [${label}]: reaching the 100-thread cap warns instead of silently truncating`, async () => {
    const threads = Array.from({ length: 100 }, (_, i) => ({
      id: `T${i}`,
      isResolved: false,
      comments: { nodes: [{ author: { login: 'alice' }, body: 'hi' }] },
    }));
    const payload = JSON.stringify({ data: { repository: { pullRequest: { reviewDecision: null, reviewThreads: { nodes: threads } } } } });
    const adapter = makeAdapter({ exec: () => ({ status: 0, stdout: payload, stderr: '' }) });
    const res = await adapter.fetchThreads({ pr: 7 });
    assert.ok(res.warnings.some((w) => /\b100\b/.test(w)), 'expected a [WARN] mentioning the 100 cap');
  });
}

// Registered lazily so a missing module fails each test individually (RED), not at import time.
runForgeContract('github', (deps) => {
  const proxy = {};
  for (const m of FORGE_METHODS) {
    proxy[m] = async (...a) => {
      const { createForgeAdapter } = await import('../src/lib/forge/index.js');
      return createForgeAdapter({ platform: 'github', ...deps })[m](...a);
    };
  }
  return proxy;
});

// Existing-behaviour regression gate for GitHubAdapter extraction: the 246 pre-existing tests
// (npm test) must stay green; this file adds no change to them.
