import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parsePrRef, resolvePrContext, fixPr } from '../src/commands/fix.js';
import { parseJsonOutput } from '../src/run/harness.js';

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function captureStd(fn) {
  const out = [];
  const err = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = (c) => { out.push(String(c)); return true; };
  process.stderr.write = (c) => { err.push(String(c)); return true; };
  try {
    await fn();
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
  return { stdout: out.join(''), stderr: err.join('') };
}

function makeSpecRepo(slug) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-fix-spec-'));
  git(['init', '-q', '-b', 'main'], repo);
  git(['config', 'user.email', 'test@example.com'], repo);
  git(['config', 'user.name', 'Test'], repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# Repo\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.sdd/\n.asdlc/\n');
  git(['add', '.'], repo);
  git(['commit', '-qm', 'init main'], repo);
  git(['checkout', '-qb', `spec/${slug}`], repo);

  const cdir = path.join(repo, 'openspec', 'changes', slug);
  fs.mkdirSync(path.join(cdir, 'specs', 'refund'), { recursive: true });
  fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'schema: agentic-repo-change\nlevel: L2\nstatus: draft\n');
  fs.writeFileSync(path.join(cdir, 'explore.md'), '# Explore\n');
  fs.writeFileSync(path.join(cdir, 'proposal.md'), '# Proposal\n\n## Why\nRefund flow.\n\n## What Changes\nAdd refund.\n\n## Capabilities\n- refund\n\n## Impact\n\n```yaml\npaths:\n  - test/refund.test.js\n```\n');
  fs.writeFileSync(path.join(cdir, 'clarifications.md'), '# Clarifications\n\n## Settled decisions\n- Q1: 14 days\n\n## Open questions\n<!-- none -->\n');
  fs.writeFileSync(path.join(cdir, 'specs', 'refund', 'spec.md'), [
    '## Purpose',
    'Process customer refunds safely within policy windows.',
    '',
    '## ADDED Requirements',
    '### Requirement: Refund Window',
    'System SHALL validate refund window.',
    '#### Scenario: Valid refund',
    '- **GIVEN** paid order',
    '- **WHEN** refund requested within 14 days',
    '- **THEN** refund succeeds.',
    '**Acceptance criteria**',
    '- [ ] AC1: Refunds within 14 days return 200 (test: test/refund.test.js)',
    '',
    '## Test Strategy',
    'Unit and integration tests covering refund window.',
  ].join('\n'));
  fs.writeFileSync(path.join(cdir, 'tasks.md'), '# Tasks\n\n- [ ] T1 Refund window\n');
  git(['add', '.'], repo);
  git(['commit', '-qm', 'seed spec'], repo);
  return { repo, cdir, branch: `spec/${slug}`, head: git(['rev-parse', 'HEAD'], repo) };
}

function makeFixAdapter(marker) {
  const script = `
const fs = require('fs');
const path = require('path');
const prompt = fs.readFileSync(0, 'utf8');
if (!prompt.includes('Blocker')) {
  console.error('review finding missing from prompt');
  process.exit(2);
}
const spec = path.join(process.cwd(), 'openspec', 'changes', 'feat-refund', 'specs', 'refund', 'spec.md');
const text = fs.readFileSync(spec, 'utf8');
if (!text.includes(${JSON.stringify(marker)})) {
  fs.writeFileSync(spec, text.replace('#### Scenario: Valid refund', ${JSON.stringify(marker)} + '\\n#### Scenario: Valid refund'));
}
console.log(JSON.stringify({ sessionId: 'fix-1', result: 'ok', text: 'amended spec' }));
`;
  return {
    id: 'mock-spec-fix',
    command: process.execPath,
    useStdin: true,
    probeArgs: ['-e', 'console.log("mock-spec-fix 1.0.0")'],
    buildArgs: () => ['-e', script],
    parseOutput: parseJsonOutput,
  };
}

test('fix: parsePrRef accepts numbers, #N, and GitHub/GitLab PR URLs', () => {
  assert.equal(parsePrRef('57'), '57');
  assert.equal(parsePrRef('#57'), '57');
  assert.equal(parsePrRef('https://github.com/akjamie/guandan/pull/57'), '57');
  assert.equal(parsePrRef('https://gitlab.example.com/group/proj/-/merge_requests/12'), '12');
  assert.throws(() => parsePrRef('abc'), (err) => err?.code === 'INVALID_PR_REF');
  assert.throws(() => parsePrRef('0'), (err) => err?.code === 'INVALID_PR_REF');
});

test('fix: resolves change ID and PR type from metadata, title, and branch', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-fix-resolve-'));
  try {
    git(['init', '-q', '-b', 'main'], repo);
    const cdir = path.join(repo, 'openspec', 'changes', 'feat-refund');
    fs.mkdirSync(path.join(cdir, 'specs', 'refund'), { recursive: true });
    fs.writeFileSync(
      path.join(cdir, '.openspec.yaml'),
      'schema: agentic-repo-change\nlevel: L2\nstatus: ready_for_impl\nprUrl: "https://github.com/org/repo/pull/57"\nlastPrType: "impl"\n',
    );

    const fromMeta = resolvePrContext({
      repoRoot: repo,
      prRef: '57',
      fetched: { title: 'custom title', headRefName: 'feature/random', labels: [] },
    });
    assert.equal(fromMeta.slug, 'feat-refund');
    assert.equal(fromMeta.type, 'impl');

    const fromTitle = resolvePrContext({
      repoRoot: repo,
      prRef: '58',
      fetched: { title: 'spec(feat-refund): refund flow', headRefName: 'work-branch', labels: [] },
    });
    assert.equal(fromTitle.slug, 'feat-refund');
    assert.equal(fromTitle.type, 'spec');

    const fromBranch = resolvePrContext({
      repoRoot: repo,
      prRef: '59',
      fetched: { title: 'no prefix', headRefName: 'asdlc/int/feat-refund/run-abc', labels: [] },
    });
    assert.equal(fromBranch.slug, 'feat-refund');
    assert.equal(fromBranch.type, 'impl');

    const fromLabels = resolvePrContext({
      repoRoot: repo,
      prRef: '60',
      fetched: { title: 'x', headRefName: 'branch', labels: ['asdlc:impl-review', 'impl'] },
      opts: { change: 'feat-refund' },
    });
    assert.equal(fromLabels.type, 'impl');

    const explicit = resolvePrContext({
      repoRoot: repo,
      prRef: '61',
      fetched: { title: 'x', headRefName: 'branch', labels: [] },
      opts: { change: 'feat-refund', type: 'spec' },
    });
    assert.equal(explicit.type, 'spec');
    assert.match(explicit.sources.join(','), /--change/);
    assert.match(explicit.sources.join(','), /--type/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('fix: auto-detects a Spec PR, resolves change ID from branch, and runs the spec auto-fix flow', async () => {
  const slug = 'feat-refund';
  const { repo, cdir, branch, head } = makeSpecRepo(slug);
  const marker = '<!-- fixed-via-asdlc-fix -->';
  try {
    const reviewBody = [
      '<!-- asdlc:review-round:1 -->',
      '## 🤖 AI Spec Review — `feat-refund`',
      '> **Verdict**: 🔴 NEEDS_REVISION',
      '',
      '1. **[Blocker]** Strict-mode hidden-field detection is a deny-list; unknown extra fields must be rejected.',
    ].join('\n');
    let markedReady = 0;
    let labeled = 0;
    const forge = {
      fetchThreads: () => ({
        state: 'OPEN',
        mergedAt: null,
        title: 'spec(feat-refund): Refund flow',
        labels: ['asdlc:spec-review', 'spec'],
        baseRefName: 'main',
        reviewDecision: null,
        warnings: [],
        headRefName: branch,
        headRefOid: head,
        threads: [],
        issueComments: [{ id: 'IC_1', author: { login: 'tech-lead' }, body: reviewBody }],
        reviews: [],
      }),
      markReady: () => { markedReady += 1; },
      addLabel: () => { labeled += 1; },
    };

    const { stdout } = await captureStd(async () => {
      const code = await fixPr('7', {
        repoRoot: repo,
        forge,
        fix: true,
        adapterOverride: makeFixAdapter(marker),
      });
      assert.equal(code, 0);
    });

    assert.match(stdout, /\[PR #7\] Spec PR -> change 'feat-refund'/);
    assert.match(stdout, /Addressed 1 spec review finding/);
    assert.match(fs.readFileSync(path.join(cdir, 'specs', 'refund', 'spec.md'), 'utf8'), /fixed-via-asdlc-fix/);
    assert.match(git(['log', '-1', '--format=%s'], repo), /spec\(feat-refund\): address PR #7 review findings/);
    assert.equal(git(['status', '--porcelain'], repo), '', 'spec fix must commit cleanly');
    assert.equal(markedReady, 1);
    assert.equal(labeled, 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('fix: routes an Implementation PR to impl triage with change ID resolved from PR branch/title', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-fix-impl-'));
  try {
    git(['init', '-q', '-b', 'main'], repo);
    git(['config', 'user.email', 'test@example.com'], repo);
    git(['config', 'user.name', 'Test'], repo);
    const cdir = path.join(repo, 'openspec', 'changes', 'fix-pr');
    fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
    fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'schema: agentic-repo-change\nlevel: L1\nworkflowMode: "single-pr"\nstatus: draft\n');
    fs.writeFileSync(path.join(cdir, 'tasks.md'), '- [x] 1.1 Done\n');
    fs.writeFileSync(path.join(cdir, '.agent-assess.json'), '{}\n');
    git(['add', '.'], repo);
    git(['commit', '-qm', 'init'], repo);
    git(['checkout', '-qb', 'asdlc/int/fix-pr/run-abc'], repo);

    const forge = {
      fetchThreads: () => ({
        state: 'OPEN',
        mergedAt: null,
        title: 'impl(fix-pr): fix it',
        labels: ['asdlc:impl-review', 'impl'],
        baseRefName: 'main',
        reviewDecision: 'COMMENTED',
        warnings: [],
        headRefName: 'asdlc/int/fix-pr/run-abc',
        headRefOid: git(['rev-parse', 'HEAD'], repo),
        threads: [{
          id: 'PRRT_1',
          isResolved: false,
          path: 'src/app.js',
          line: 3,
          comments: { nodes: [{ author: { login: 'reviewer' }, body: 'Please fix this bug in the handler' }] },
        }],
        issueComments: [],
        reviews: [],
      }),
      replyThread: () => {},
      resolveThread: () => {},
      addLabel: () => {},
      postComment: () => {},
    };

    const { stdout } = await captureStd(async () => {
      const code = await fixPr('58', { repoRoot: repo, forge, agent: true });
      assert.equal(code, 0);
    });

    assert.match(stdout, /\[PR #58\] Implementation PR -> change 'fix-pr'/);
    assert.match(stdout, /Round 1\/3: 1 actionable/);
    assert.match(stdout, /ACTION_REQUIRED|Please fix this bug/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('fix: implementation PR escalated in-place (no status field) is not blocked by NOT_APPROVED', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-fix-escalated-'));
  try {
    git(['init', '-q', '-b', 'main'], repo);
    git(['config', 'user.email', 'test@example.com'], repo);
    git(['config', 'user.name', 'Test'], repo);
    const cdir = path.join(repo, 'openspec', 'changes', 'm2-bot-v1');
    fs.mkdirSync(path.join(cdir, 'specs', 'bot-decision'), { recursive: true });
    fs.writeFileSync(path.join(cdir, '.openspec.yaml'), [
      'schema: agentic-repo-change',
      'level: "L2"',
      'workflowMode: "spec-first"',
      'escalatedInImpl: "true"',
      'targetBranch: "main"',
      'lastPrType: "impl"',
      'prUrl: "https://github.com/akjamie/guandan/pull/60"',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(cdir, 'tasks.md'), '- [x] 1.1 Done\n');
    git(['add', '.'], repo);
    git(['commit', '-qm', 'init'], repo);
    git(['checkout', '-qb', 'asdlc/int/m2-bot-v1/run-mxwmtadk-bbbd54'], repo);

    const forge = {
      fetchThreads: () => ({
        state: 'OPEN',
        mergedAt: null,
        title: 'impl(m2-bot-v1): Bot decisions',
        labels: ['asdlc:impl-review', 'impl'],
        baseRefName: 'main',
        reviewDecision: null,
        warnings: [],
        headRefName: 'asdlc/int/m2-bot-v1/run-mxwmtadk-bbbd54',
        headRefOid: git(['rev-parse', 'HEAD'], repo),
        threads: [],
        issueComments: [],
        reviews: [],
      }),
    };

    const { stdout } = await captureStd(async () => {
      const code = await fixPr('60', { repoRoot: repo, forge, agent: true });
      assert.equal(code, 0);
    });
    assert.match(stdout, /\[PR #60\] Implementation PR -> change 'm2-bot-v1'/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('fix: refuses local branch ahead of remote PR head (PR_FIX_LOCAL_AHEAD) to avoid contaminated retries', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-fix-ahead-'));
  try {
    git(['init', '-q', '-b', 'main'], repo);
    git(['config', 'user.email', 'test@example.com'], repo);
    git(['config', 'user.name', 'Test'], repo);
    const cdir = path.join(repo, 'openspec', 'changes', 'fix-pr');
    fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
    fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'schema: agentic-repo-change\nlevel: L1\nworkflowMode: "single-pr"\nstatus: draft\n');
    fs.writeFileSync(path.join(cdir, 'tasks.md'), '- [x] 1.1 Done\n');
    fs.writeFileSync(path.join(cdir, '.agent-assess.json'), '{}\n');
    git(['add', '.'], repo);
    git(['commit', '-qm', 'init'], repo);
    git(['checkout', '-qb', 'asdlc/int/fix-pr/run-abc'], repo);
    const remoteHead = git(['rev-parse', 'HEAD'], repo);
    fs.writeFileSync(path.join(repo, 'local-only.txt'), 'unpushed\n');
    git(['add', 'local-only.txt'], repo);
    git(['commit', '-qm', 'fix: local failed attempt (ref: #IC_failed)'], repo);

    const forge = {
      fetchThreads: () => ({
        state: 'OPEN',
        mergedAt: null,
        title: 'impl(fix-pr): fix it',
        labels: ['asdlc:impl-review', 'impl'],
        baseRefName: 'main',
        warnings: [],
        headRefName: 'asdlc/int/fix-pr/run-abc',
        headRefOid: remoteHead,
        threads: [],
        issueComments: [],
        reviews: [],
      }),
    };
    await assert.rejects(
      () => fixPr('58', { repoRoot: repo, forge, fix: true }),
      (err) => err?.code === 'PR_FIX_LOCAL_AHEAD',
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('fix: refuses merged Spec PR with approve hint and merged Impl PR with archive hint', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-fix-merged-'));
  try {
    git(['init', '-q', '-b', 'main'], repo);
    const cdir = path.join(repo, 'openspec', 'changes', 'feat-refund');
    fs.mkdirSync(path.join(cdir, 'specs', 'refund'), { recursive: true });
    fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'schema: agentic-repo-change\nlevel: L2\nstatus: draft\n');

    const specForge = {
      fetchThreads: () => ({
        state: 'MERGED',
        mergedAt: '2026-12-20T12:04:10Z',
        baseRefName: 'main',
        title: 'spec(feat-refund): Refund flow',
        labels: ['asdlc:spec-review', 'spec'],
        headRefName: 'spec/feat-refund',
        threads: [],
        issueComments: [],
        reviews: [],
        warnings: [],
      }),
    };
    await assert.rejects(
      () => fixPr('57', { repoRoot: repo, forge: specForge }),
      (err) => err?.code === 'PR_ALREADY_MERGED' && /asdlc approve feat-refund/.test(err.hint || ''),
    );

    const implForge = {
      fetchThreads: () => ({
        state: 'MERGED',
        mergedAt: '2026-12-20T12:04:10Z',
        baseRefName: 'main',
        title: 'impl(feat-refund): Refund flow',
        labels: ['asdlc:impl-review', 'impl'],
        headRefName: 'asdlc/int/feat-refund/run-abc',
        threads: [],
        issueComments: [],
        reviews: [],
        warnings: [],
      }),
    };
    await assert.rejects(
      () => fixPr('58', { repoRoot: repo, forge: implForge }),
      (err) => err?.code === 'PR_ALREADY_MERGED' && /asdlc archive feat-refund/.test(err.hint || ''),
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('fix: refuses closed PR without merge', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-fix-closed-'));
  try {
    git(['init', '-q', '-b', 'main'], repo);
    const cdir = path.join(repo, 'openspec', 'changes', 'feat-refund');
    fs.mkdirSync(path.join(cdir, 'specs', 'refund'), { recursive: true });
    fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'schema: agentic-repo-change\nlevel: L2\nstatus: draft\n');
    const forge = {
      fetchThreads: () => ({
        state: 'CLOSED',
        mergedAt: null,
        baseRefName: 'main',
        title: 'spec(feat-refund): Refund flow',
        labels: ['asdlc:spec-review', 'spec'],
        headRefName: 'spec/feat-refund',
        threads: [],
        issueComments: [],
        reviews: [],
        warnings: [],
      }),
    };
    await assert.rejects(
      () => fixPr('57', { repoRoot: repo, forge }),
      (err) => err?.code === 'PR_CLOSED',
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('fix --json: emits one machine-readable JSON object for spec PR triage', async () => {
  const slug = 'feat-refund';
  const { repo, branch, head } = makeSpecRepo(slug);
  try {
    const reviewBody = [
      '<!-- asdlc:review-round:1 -->',
      '## 🤖 AI Spec Review — `feat-refund`',
      '> **Verdict**: 🔴 NEEDS_REVISION',
      '',
      '1. **[Blocker]** Strict-mode hidden-field detection is a deny-list.',
    ].join('\n');
    const forge = {
      fetchThreads: () => ({
        state: 'OPEN',
        title: 'spec(feat-refund): Refund flow',
        labels: ['asdlc:spec-review', 'spec'],
        baseRefName: 'main',
        reviewDecision: null,
        warnings: [],
        headRefName: branch,
        headRefOid: head,
        threads: [],
        issueComments: [{ id: 'IC_1', author: { login: 'tech-lead' }, body: reviewBody }],
        reviews: [],
      }),
      markReady: () => {},
      addLabel: () => {},
    };

    const { stdout } = await captureStd(async () => {
      const code = await fixPr('7', { repoRoot: repo, forge, json: true, dryRun: true });
      assert.equal(code, 0);
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.changeId, 'feat-refund');
    assert.equal(parsed.pr, '7');
    assert.ok(parsed.triage);
    assert.equal(parsed.fix, null);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('fix: CLI help exposes only the minimal parameter surface', async () => {
  const { buildCli } = await import('../src/cli.js');
  const cmd = buildCli().commands.find((c) => c.name() === 'fix');
  assert.ok(cmd, 'fix command must be registered');
  const help = cmd.helpInformation();
  for (const visible of ['--dry-run', '--json', '--change <id>', '--verbose']) {
    assert.ok(help.includes(visible), `expected visible option in help: ${visible}`);
  }
  for (const hiddenOpt of ['--type', '--fix', '--no-fix', '--resolve-thread', '--harness', '--model', '--runner-mode', '--quiet', '--agent', '--repo-root']) {
    assert.ok(!help.includes(hiddenOpt), `advanced option should be hidden from help: ${hiddenOpt}`);
  }
});

test('fix: --no-fix behaves as a dry-run alias (no spec commit, no remote mutations)', async () => {
  const slug = 'feat-refund';
  const { repo, cdir, branch, head } = makeSpecRepo(slug);
  try {
    const reviewBody = [
      '<!-- asdlc:review-round:1 -->',
      '## 🤖 AI Spec Review — `feat-refund`',
      '> **Verdict**: 🔴 NEEDS_REVISION',
      '',
      '1. **[Blocker]** Strict-mode hidden-field detection is a deny-list.',
    ].join('\n');
    let markedReady = 0;
    let labeled = 0;
    const forge = {
      fetchThreads: () => ({
        state: 'OPEN',
        title: 'spec(feat-refund): Refund flow',
        labels: ['asdlc:spec-review', 'spec'],
        baseRefName: 'main',
        reviewDecision: null,
        warnings: [],
        headRefName: branch,
        headRefOid: head,
        threads: [],
        issueComments: [{ id: 'IC_1', author: { login: 'tech-lead' }, body: reviewBody }],
        reviews: [],
      }),
      markReady: () => { markedReady += 1; },
      addLabel: () => { labeled += 1; },
    };

    const { stdout } = await captureStd(async () => {
      const code = await fixPr('7', { repoRoot: repo, forge, fix: false });
      assert.equal(code, 0);
    });
    assert.match(stdout, /Found 1 human reply\/review item\(s\)/);
    assert.match(stdout, /Amend openspec\/changes\/feat-refund/);
    assert.equal(git(['log', '-1', '--format=%s'], repo), 'seed spec');
    assert.doesNotMatch(fs.readFileSync(path.join(cdir, 'specs', 'refund', 'spec.md'), 'utf8'), /fixed-via-asdlc-fix/);
    assert.equal(markedReady, 0);
    assert.equal(labeled, 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
