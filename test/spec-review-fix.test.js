import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { syncSpecFromPr } from '../src/commands/new.js';
import { parseJsonOutput } from '../src/run/harness.js';

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeSpecRepo(slug) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-spec-review-fix-'));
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
if (!prompt.includes('Blocker') || !prompt.includes('cross-field')) {
  console.error('review findings missing from prompt');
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

test('new --from-pr: standalone default invokes planning harness, amends spec, lints, and commits cleanly', async () => {
  const slug = 'feat-refund';
  const { repo, cdir, branch, head } = makeSpecRepo(slug);
  const marker = '<!-- addressed-cross-field-consistency -->';
  try {
    const reviewBody = [
      '<!-- asdlc:review-round:1 -->',
      '## 🤖 AI Spec Review — `feat-refund`',
      '> **Verdict**: 🔴 NEEDS_REVISION',
      '',
      '1. **[Blocker]** Strict-mode hidden-field detection is a deny-list; unknown extra fields must be rejected.',
      '2. **[Major]** Add cross-field consistency rules for redundant facts.',
    ].join('\n');
    const forge = {
      fetchThreads: () => ({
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

    let out = '';
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk) => { out += String(chunk); return true; };
    try {
      const code = await syncSpecFromPr(slug, {
        repoRoot: repo,
        fromPr: '7',
        forge,
        fix: true,
        adapterOverride: makeFixAdapter(marker),
      });
      assert.equal(code, 0);
    } finally {
      process.stdout.write = origWrite;
    }

    assert.match(fs.readFileSync(path.join(cdir, 'specs', 'refund', 'spec.md'), 'utf8'), /addressed-cross-field-consistency/);
    assert.match(git(['log', '-1', '--format=%s'], repo), /spec\(feat-refund\): address PR #7 review findings/);
    assert.equal(git(['status', '--porcelain'], repo), '', 'spec fix must commit its changes cleanly');
    assert.match(out, /Addressed 1 spec review finding/);
    assert.match(out, /spec lint pre-flight passed/);
    assert.doesNotMatch(out, /"results"\s*:/, 'normal TUI output must not dump raw lint JSON');
    assert.doesNotMatch(out, /"name"\s*:\s*"change"/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('new --from-pr refuses already-merged PR without mutating spec or invoking harness', async () => {
  const slug = 'feat-refund';
  const { repo, cdir, branch, head } = makeSpecRepo(slug);
  try {
    const before = fs.readFileSync(path.join(cdir, 'specs', 'refund', 'spec.md'), 'utf8');
    const beforeHead = git(['rev-parse', 'HEAD'], repo);
    const forge = {
      fetchThreads: () => ({
        state: 'MERGED',
        mergedAt: '2026-12-20T12:04:10Z',
        baseRefName: 'main',
        reviewDecision: null,
        warnings: [],
        headRefName: branch,
        headRefOid: head,
        threads: [],
        issueComments: [{ id: 'IC_1', author: { login: 'tech-lead' }, body: '<!-- asdlc:review-round:1 -->\n## 🤖 AI Spec Review — `feat-refund`\n> **Verdict**: 🔴 NEEDS_REVISION\n1. **[Blocker]** x' }],
        reviews: [],
      }),
      markReady: () => { throw new Error('must not markReady merged PR'); },
      addLabel: () => { throw new Error('must not label merged PR'); },
    };
    await assert.rejects(
      () => syncSpecFromPr(slug, {
        repoRoot: repo,
        fromPr: '57',
        forge,
        fix: true,
        adapterOverride: makeFixAdapter('<!-- should-not-run -->'),
      }),
      (err) => err?.code === 'PR_ALREADY_MERGED' && /asdlc approve feat-refund/.test(err.hint || ''),
    );
    assert.equal(fs.readFileSync(path.join(cdir, 'specs', 'refund', 'spec.md'), 'utf8'), before);
    assert.equal(git(['rev-parse', 'HEAD'], repo), beforeHead);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('new --from-pr --json emits one machine-readable JSON object (no raw lint JSON dump)', async () => {
  const slug = 'feat-refund';
  const { repo, branch, head } = makeSpecRepo(slug);
  try {
    const reviewBody = [
      '<!-- asdlc:review-round:1 -->',
      '## 🤖 AI Spec Review — `feat-refund`',
      '> **Verdict**: 🔴 NEEDS_REVISION',
      '1. **[Blocker]** Strict-mode hidden-field detection is a deny-list.',
    ].join('\n');
    const forge = {
      fetchThreads: () => ({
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
    let out = '';
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk) => { out += String(chunk); return true; };
    try {
      const code = await syncSpecFromPr(slug, { repoRoot: repo, fromPr: '7', forge, json: true });
      assert.equal(code, 0);
    } finally {
      process.stdout.write = origWrite;
    }
    const parsed = JSON.parse(out);
    assert.equal(parsed.changeId, 'feat-refund');
    assert.equal(parsed.actionableCount, 1);
    assert.equal(parsed.fix, null);
    assert.equal(parsed.lint.pass, true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('new --from-pr --no-fix/agent mode stays read-only and prints actionable TUI summary without lint JSON', async () => {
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
    const forge = {
      fetchThreads: () => ({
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

    let out = '';
    let errOut = '';
    const origWrite = process.stdout.write.bind(process.stdout);
    const origErrWrite = process.stderr.write.bind(process.stderr);
    process.stdout.write = (chunk) => { out += String(chunk); return true; };
    process.stderr.write = (chunk) => { errOut += String(chunk); return true; };
    try {
      const code = await syncSpecFromPr(slug, {
        repoRoot: repo,
        fromPr: '7',
        forge,
        agent: true,
      });
      assert.equal(code, 0);
    } finally {
      process.stdout.write = origWrite;
      process.stderr.write = origErrWrite;
    }

    assert.equal(git(['log', '-1', '--format=%s'], repo), 'seed spec', 'agent mode must not auto-commit');
    assert.doesNotMatch(fs.readFileSync(path.join(cdir, 'specs', 'refund', 'spec.md'), 'utf8'), /addressed-cross-field-consistency/);
    assert.match(out + errOut, /actionable finding\(s\) require spec amendments/);
    assert.match(out, /Strict-mode hidden-field detection/);
    assert.match(out, /Amend openspec\/changes\/feat-refund/);
    assert.doesNotMatch(out, /"results"\s*:/, 'normal output must not dump raw lint JSON');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
