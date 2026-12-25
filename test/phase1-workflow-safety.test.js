import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { newChange } from '../src/commands/new.js';
import { ensureTasksYamlForApply, runV2ApplyPipeline, prepareAutoPrWorkspace } from '../src/commands/apply.js';
import { normalizeIssueReference } from '../src/lib/intake.js';
import { preflightStandaloneNew } from '../src/lib/preflight.js';
import { parseJsonOutput } from '../src/run/harness.js';

function gitExec(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepo(prefix = 'asdlc-phase1-') {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(repo, 'openspec'), { recursive: true });
  gitExec(['init', '-q', '-b', 'main'], repo);
  gitExec(['config', 'user.name', 't'], repo);
  gitExec(['config', 'user.email', 't@x'], repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n', 'utf8');
  gitExec(['add', '.'], repo);
  gitExec(['commit', '-q', '-m', 'init'], repo);
  return repo;
}

test('Phase1 intake: bare issue refs resolve via origin remote; strict fallback rejected; slug derives from real issue', () => {
  const repo = initRepo();
  try {
    gitExec(['remote', 'add', 'origin', 'https://github.com/acme/demo.git'], repo);
    assert.equal(normalizeIssueReference('6', { repoRoot: repo }), 'acme/demo#6');
    assert.equal(normalizeIssueReference('#6', { repoRoot: repo }), 'acme/demo#6');
    assert.equal(normalizeIssueReference('GH-6', { repoRoot: repo }), 'acme/demo#6');

    const ghCalls = [];
    const ghRunner = (cmd, args) => {
      ghCalls.push({ cmd, args });
      return {
        status: 0,
        stdout: JSON.stringify({
          number: 6,
          title: '[M2] Tribute obligations and highest-card payment',
          body: 'Implement tribute, return tribute, anti-tribute, and double-tribute lead.',
          labels: [{ name: 'rules' }],
          url: 'https://github.com/acme/demo/issues/6',
        }),
      };
    };
    const slug = newChange(null, {
      repoRoot: repo,
      openspec: false,
      fromIssue: ['6'],
      ghRunner,
      allowDeferredIntake: false,
      env: {},
    });
    assert.match(slug, /tribute/);
    assert.notEqual(slug, 'external-issue-reference-6');
    assert.equal(ghCalls.length, 1);
    assert.deepEqual(ghCalls[0].args.slice(0, 5), ['issue', 'view', '6', '--repo', 'acme/demo']);
    const indexText = fs.readFileSync(path.join(repo, 'openspec', 'changes', slug, 'intake', 'index.yaml'), 'utf8');
    assert.match(indexText, /provider: github/);
    assert.match(indexText, /status: fetched/);
    assert.match(indexText, /title: "\['?M2'?\] Tribute obligations|title: "\[M2\] Tribute obligations/);

    const repo2 = initRepo('asdlc-phase1-strict-');
    try {
      gitExec(['remote', 'add', 'origin', 'https://github.com/acme/demo.git'], repo2);
      assert.throws(() => newChange(null, {
        repoRoot: repo2,
        openspec: false,
        fromIssue: ['acme/demo#99'],
        issueFetcher: () => ({
          provider: 'github',
          status: 'deferred_to_skill',
          title: null,
          content: 'External Issue Reference: 99',
        }),
        allowDeferredIntake: false,
        env: {},
      }), (err) => err?.code === 'INTAKE_FETCH_FAILED');
      const changesDir = path.join(repo2, 'openspec', 'changes');
      const created = fs.existsSync(changesDir) ? fs.readdirSync(changesDir) : [];
      assert.deepEqual(created, [], 'failed intake must not scaffold a change directory');

      // Explicit deferred-intake mode (used by IDE/agent sessions) must still
      // fall back to a stable issue reference, never a placeholder-derived slug.
      const repo3 = initRepo('asdlc-phase1-deferred-');
      try {
        gitExec(['remote', 'add', 'origin', 'https://github.com/acme/demo.git'], repo3);
        const deferredSlug = newChange(null, {
          repoRoot: repo3,
          openspec: false,
          fromIssue: ['99'],
          issueFetcher: () => ({
            provider: 'github',
            status: 'deferred_to_skill',
            title: null,
            content: 'External Issue Reference: acme/demo#99\nResolved via skill tier: bundled-fallback',
          }),
          allowDeferredIntake: true,
          env: {},
        });
        assert.equal(deferredSlug, 'issue-99');
        assert.doesNotMatch(deferredSlug, /fallback|reference/);
      } finally {
        fs.rmSync(repo3, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(repo2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Phase1 preflight: dirty worktree rejected; clean stale branch switches to base branch', () => {
  const repo = initRepo('asdlc-phase1-preflight-');
  try {
    fs.writeFileSync(path.join(repo, 'README.md'), '# changed\n', 'utf8');
    assert.throws(() => preflightStandaloneNew(repo, { env: {} }), (err) => err?.code === 'DIRTY_WORKTREE' && /README\.md/.test(err.message));
    assert.equal(gitExec(['rev-parse', '--abbrev-ref', 'HEAD'], repo), 'main');
    fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n', 'utf8');

    fs.writeFileSync(path.join(repo, 'dirty.txt'), 'wip\n', 'utf8');
    assert.throws(() => preflightStandaloneNew(repo, { env: {} }), (err) => err?.code === 'DIRTY_WORKTREE' && /dirty\.txt/.test(err.message));
    assert.equal(gitExec(['rev-parse', '--abbrev-ref', 'HEAD'], repo), 'main');

    fs.rmSync(path.join(repo, 'dirty.txt'));
    gitExec(['checkout', '-q', '-b', 'asdlc/int/old/run-1'], repo);
    fs.writeFileSync(path.join(repo, 'old-branch.txt'), 'old\n', 'utf8');
    gitExec(['add', 'old-branch.txt'], repo);
    gitExec(['commit', '-q', '-m', 'old work'], repo);

    const res = preflightStandaloneNew(repo, { env: {} });
    assert.equal(res.sourceBranch, 'main');
    assert.equal(res.sourceRef, 'main');
    assert.equal(res.sourceSha, gitExec(['rev-parse', 'main'], repo));
    assert.equal(res.switchedFrom, 'asdlc/int/old/run-1');
    assert.equal(gitExec(['rev-parse', '--abbrev-ref', 'HEAD'], repo), 'main');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

function setupPipelineRepo(slug) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-phase1-e2e-'));
  gitExec(['init', '-q', '-b', 'main'], repo);
  gitExec(['config', 'user.name', 't'], repo);
  gitExec(['config', 'user.email', 't@x'], repo);
  fs.mkdirSync(path.join(repo, 'openspec'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src', 'demo'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'test', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.gitignore'), '.asdlc/\n.sdd/**/runner-events.jsonl\n.sdd/**/dag-state.json\n.sdd/**/runs/\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }), 'utf8');
  fs.writeFileSync(path.join(repo, 'openspec', 'config.yaml'), 'schema: agentic-repo-change\ntest:\n  runner: "node --test"\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'demo', 'app.js'), 'export function ok() { return false; }\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'test', 'demo', 'base.test.js'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('base', () => assert.equal(1, 1));\n", 'utf8');
  const cdir = path.join(repo, 'openspec', 'changes', slug);
  fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
  fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'schema: agentic-repo-change\nlevel: L1\nstatus: ready_for_impl\n', 'utf8');
  fs.writeFileSync(path.join(cdir, 'proposal.md'), '# Proposal\n\n## Impact\n\n```yaml\npaths:\n  - src/demo/**\n  - test/demo/**\n```\n', 'utf8');
  fs.writeFileSync(path.join(cdir, 'specs', 'core', 'spec.md'), '## Purpose\nE2E.\n## ADDED Requirements\n### Requirement: App\nThe system SHALL work.\n#### Scenario: S\n- **GIVEN** a\n- **WHEN** b\n- **THEN** c\n- [ ] AC1: works (test: test/demo/app.test.js)\n## Test Strategy\nUnit\n', 'utf8');
  gitExec(['add', '-A'], repo);
  gitExec(['commit', '-q', '-m', 'seed'], repo);
  return repo;
}

function makeMockAdapter(artifacts) {
  const counterPath = path.join(artifacts, 'task-runs.txt');
  const script = `
const fs = require('fs'); const path = require('path'); const { execFileSync } = require('child_process');
const cwd = process.cwd();
const prompt = fs.readFileSync(0, 'utf8');
if (prompt.includes('independent code reviewer') || prompt.includes('verdict')) {
  console.log(JSON.stringify({ sessionId: 'rev-1', verdict: 'APPROVE', result: 'ok', text: 'verdict: APPROVE' }));
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(counterPath)}, 'run\\n');
fs.mkdirSync(path.join(cwd, 'src', 'demo'), { recursive: true });
fs.mkdirSync(path.join(cwd, 'test', 'demo'), { recursive: true });
fs.writeFileSync(path.join(cwd, 'test', 'demo', 'app.test.js'), "import test from 'node:test';\\nimport assert from 'node:assert/strict';\\nimport { ok } from '../../src/demo/app.js';\\ntest('ac1', () => assert.equal(ok(), true));\\n");
execFileSync('git', ['add', '-A'], { cwd });
execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'test(T1): red'], { cwd });
fs.writeFileSync(path.join(cwd, 'src', 'demo', 'app.js'), 'export function ok() { return true; }\\n');
execFileSync('git', ['add', '-A'], { cwd });
execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'feat(T1): green'], { cwd });
console.log(JSON.stringify({ sessionId: 'impl-1', result: 'ok', text: 'done' }));
`;
  return {
    id: 'mock-phase1',
    command: process.execPath,
    useStdin: true,
    probeArgs: ['-e', 'console.log("mock-phase1 2.2.0")'],
    buildArgs: () => ['-e', script],
    parseOutput: parseJsonOutput,
  };
}

test('Phase1 E2E: auto-PR runs in isolated worktree from dirty user checkout and resume skips completed tasks', async () => {
  const slug = 'phase1-auto-pr';
  const repo = setupPipelineRepo(slug);
  const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-phase1-art-'));
  try {
    const prep = ensureTasksYamlForApply(repo, slug);
    assert.equal(prep.ready, true);
    const adapter = makeMockAdapter(artifacts);
    const counterPath = path.join(artifacts, 'task-runs.txt');

    // Dirty user checkout on an unrelated/stale branch while tasks/review run in worktrees.
    fs.writeFileSync(path.join(repo, 'user-wip.txt'), 'do not touch\n', 'utf8');
    gitExec(['checkout', '-q', '-b', 'stale-branch'], repo);
    fs.writeFileSync(path.join(repo, 'stale-user.txt'), 'stale wip\n', 'utf8');

    let seenPrRoot = null;
    let seenBranch = null;
    let seenLedger = false;
    let seenTasksYaml = false;
    const prCreator = async (prSlug, target, prOpts) => {
      seenPrRoot = prOpts.repoRoot;
      assert.notEqual(path.resolve(seenPrRoot), path.resolve(repo));
      seenBranch = gitExec(['rev-parse', '--abbrev-ref', 'HEAD'], seenPrRoot);
      seenLedger = fs.existsSync(path.join(seenPrRoot, '.sdd', 'changes', prSlug, 'runner-events.jsonl'));
      seenTasksYaml = fs.existsSync(path.join(seenPrRoot, '.sdd', 'changes', prSlug, 'tasks.yaml'));
      return { slug: prSlug, type: 'impl', number: 77, url: 'https://github.com/acme/demo/pull/77' };
    };

    const out = await runV2ApplyPipeline({
      changeId: slug,
      repoRoot: repo,
      slug,
      tasksYamlPath: prep.path,
      adapterOverride: adapter,
      prCreator,
      opts: { protectedBranch: 'main', runnerMode: 'goal', worktree: true, json: true, autoPr: true },
    });
    assert.equal(out.exitCode, 0, JSON.stringify({ reason: out.res?.pausedReason, review: out.reviewLoopResult?.review?.verdict }));
    assert.equal(out.res.pr.number, 77);
    assert.equal(seenLedger, true);
    assert.equal(seenTasksYaml, true, 'PR workspace must carry compiled tasks.yaml for verify evidence-binding');
    assert.match(seenBranch, /^asdlc\/int\//);
    assert.equal(fs.existsSync(seenPrRoot), false, 'temporary PR workspace must be removed');
    assert.equal(gitExec(['rev-parse', '--abbrev-ref', 'HEAD'], repo), 'stale-branch');
    assert.equal(fs.readFileSync(path.join(repo, 'user-wip.txt'), 'utf8'), 'do not touch\n');
    assert.equal(fs.readFileSync(path.join(repo, 'stale-user.txt'), 'utf8'), 'stale wip\n');
    assert.equal(fs.readFileSync(counterPath, 'utf8').trim().split(/\r?\n/).length, 1, 'task should run once');

    // Second run: resume after a simulated PR failure must not rerun completed task/review work.
    const failingRepo = setupPipelineRepo(slug);
    try {
      const prep2 = ensureTasksYamlForApply(failingRepo, slug);
      const counter2 = path.join(artifacts, 'task-runs-2.txt');
      const adapter2 = makeMockAdapter(artifacts);
      // custom counter path handled by replacing adapter script counter file name; use artifacts dir clone
      const art2 = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-phase1-art2-'));
      const adapterB = makeMockAdapter(art2);
      fs.writeFileSync(path.join(failingRepo, 'dirty-resume.txt'), 'keep dirty\n', 'utf8');
      let first = true;
      const prCreatorFaulty = async (prSlug, target, prOpts) => {
        if (first) {
          first = false;
          throw new Error('simulated transient PR failure');
        }
        return { slug: prSlug, type: 'impl', number: 78, url: 'https://github.com/acme/demo/pull/78' };
      };
      await assert.rejects(() => runV2ApplyPipeline({
        changeId: slug,
        repoRoot: failingRepo,
        slug,
        tasksYamlPath: prep2.path,
        adapterOverride: adapterB,
        prCreator: prCreatorFaulty,
        opts: { protectedBranch: 'main', runnerMode: 'goal', worktree: true, json: true, autoPr: true },
      }), /simulated transient PR failure/);
      const runsAfterFirst = fs.readFileSync(path.join(art2, 'task-runs.txt'), 'utf8').trim().split(/\r?\n/).length;
      assert.equal(runsAfterFirst, 1);

      const out2 = await runV2ApplyPipeline({
        changeId: slug,
        repoRoot: failingRepo,
        slug,
        tasksYamlPath: prep2.path,
        adapterOverride: { ...adapterB, buildArgs: () => ['-e', 'process.exit(99)'] },
        prCreator: prCreatorFaulty,
        opts: { protectedBranch: 'main', runnerMode: 'goal', worktree: true, json: true, autoPr: true },
      });
      assert.equal(out2.exitCode, 0);
      assert.equal(out2.res.pr.number, 78);
      assert.equal(fs.readFileSync(path.join(art2, 'task-runs.txt'), 'utf8').trim().split(/\r?\n/).length, 1, 'resume must not rerun tasks');
      assert.equal(fs.readFileSync(path.join(failingRepo, 'dirty-resume.txt'), 'utf8'), 'keep dirty\n');
      fs.rmSync(art2, { recursive: true, force: true });
    } finally {
      fs.rmSync(failingRepo, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(artifacts, { recursive: true, force: true });
  }
});
