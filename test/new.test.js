import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { newChange } from '../src/commands/new.js';

function tmpRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-new-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  fs.mkdirSync(path.join(repo, 'openspec'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'README.md'), '# test');
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'init'], { cwd: repo });
  return repo;
}

test('newChange: auto-seeds design.md when requirement mentions UI or API keywords', () => {
  const repo = tmpRepo();
  const slug = newChange('build responsive web ui for tourism itinerary recommendations', { repoRoot: repo, openspec: false });
  const cdir = path.join(repo, 'openspec', 'changes', slug);
  const designPath = path.join(cdir, 'design.md');

  assert.ok(fs.existsSync(designPath), 'design.md should be auto-seeded for UI requirement');
  const content = fs.readFileSync(designPath, 'utf8');
  assert.ok(content.includes('Technical Design'));
  assert.ok(content.includes('System Architecture'));
  assert.ok(content.includes('Interface Contracts'));
  assert.ok(content.includes('External Services'));
  assert.ok(content.includes('UI/UX Design, Visual Hierarchy & Aesthetics'));
  assert.ok(content.includes('sequenceDiagram'));
  assert.ok(content.includes('Anti-AI Slop Mandate'));
  assert.ok(content.includes('frontend-design'));
  assert.ok(content.includes('api-design'));
  assert.ok(content.includes('Idempotency-Key'));
});

test('newChange: seeds design.md when --design flag is explicitly passed', () => {
  const repo = tmpRepo();
  const slug = newChange('small logic adjustment', { repoRoot: repo, design: true, id: 'logic-adj', openspec: false });
  const cdir = path.join(repo, 'openspec', 'changes', slug);
  const designPath = path.join(cdir, 'design.md');

  assert.ok(fs.existsSync(designPath), 'design.md should be seeded when --design is true');
});

test('newChange: respects --no-design even if requirement matches keywords', () => {
  const repo = tmpRepo();
  const slug = newChange('build web ui screen', { repoRoot: repo, design: false, id: 'no-design-slug', openspec: false });
  const cdir = path.join(repo, 'openspec', 'changes', slug);
  const designPath = path.join(cdir, 'design.md');

  assert.ok(!fs.existsSync(designPath), 'design.md should not be seeded when design is false');
});

test('newChange: does not seed design.md for simple non-technical requirement', () => {
  const repo = tmpRepo();
  const slug = newChange('update greeting text message in config', { repoRoot: repo, id: 'simple-greeting', openspec: false });
  const cdir = path.join(repo, 'openspec', 'changes', slug);
  const designPath = path.join(cdir, 'design.md');

  assert.ok(!fs.existsSync(designPath), 'design.md should not be seeded for non-UI/non-tech requirement');
});

test('newChange: auto-seeds design.md when requirement mentions security or NFR keywords', () => {
  const repo = tmpRepo();
  const slug = newChange('implement rate limiting and security token encryption', { repoRoot: repo, openspec: false });
  const cdir = path.join(repo, 'openspec', 'changes', slug);
  const designPath = path.join(cdir, 'design.md');

  assert.ok(fs.existsSync(designPath), 'design.md should be auto-seeded for security/NFR requirement');
  const content = fs.readFileSync(designPath, 'utf8');
  assert.ok(content.includes('Security Architecture & Operational NFRs'));
});

test('newChange: defaults to conversational grill-me mode with anti-fatigue guardrails', () => {
  const repo = tmpRepo();
  const slug = newChange('implement payment receipt webhook handler', { repoRoot: repo, openspec: false });
  const cdir = path.join(repo, 'openspec', 'changes', slug);
  const clarPath = path.join(cdir, 'clarifications.md');
  const metaPath = path.join(cdir, '.openspec.yaml');

  assert.ok(fs.existsSync(clarPath), 'clarifications.md must exist');
  const clar = fs.readFileSync(clarPath, 'utf8');
  assert.ok(clar.includes('Mode: interactive (grill-me)'), 'clarifications.md should default to interactive mode');
  assert.ok(clar.includes('Anti-Fatigue Guardrails'), 'clarifications.md should include anti-fatigue guardrails');

  const meta = fs.readFileSync(metaPath, 'utf8');
  assert.ok(meta.includes('grillMode: "interactive"'), '.openspec.yaml should record interactive grillMode');
});

test('newChange: supports --batch-grill option for batch-grill-me frontier interview', () => {
  const repo = tmpRepo();
  const slug = newChange('implement payment receipt webhook handler', { repoRoot: repo, batchGrill: true, id: 'batch-webhook', openspec: false });
  const cdir = path.join(repo, 'openspec', 'changes', slug);
  const clarPath = path.join(cdir, 'clarifications.md');
  const metaPath = path.join(cdir, '.openspec.yaml');

  assert.ok(fs.existsSync(clarPath), 'clarifications.md must exist');
  const clar = fs.readFileSync(clarPath, 'utf8');
  assert.ok(clar.includes('Mode: batch-grill'), 'clarifications.md should state batch-grill mode');
  assert.ok(clar.includes('batch-grill-me'), 'clarifications.md should instruct batch-grill-me interview');

  const meta = fs.readFileSync(metaPath, 'utf8');
  assert.ok(meta.includes('grillMode: "batch"'), '.openspec.yaml should record batch grillMode');
});

test('newChange: supports --no-grill option to bypass interactive grilling', () => {
  const repo = tmpRepo();
  const slug = newChange('fix typo in error message', { repoRoot: repo, grill: false, id: 'typo-fix', openspec: false });
  const cdir = path.join(repo, 'openspec', 'changes', slug);
  const clarPath = path.join(cdir, 'clarifications.md');
  const metaPath = path.join(cdir, '.openspec.yaml');

  assert.ok(fs.existsSync(clarPath), 'clarifications.md must exist');
  const clar = fs.readFileSync(clarPath, 'utf8');
  assert.ok(clar.includes('Mode: no-grill (self-settled)'), 'clarifications.md should state no-grill mode');
  assert.ok(clar.includes('<!-- (none) -->'), 'clarifications.md should note open questions are none');

  const meta = fs.readFileSync(metaPath, 'utf8');
  assert.ok(meta.includes('grillMode: "none"'), '.openspec.yaml should record none grillMode');
});

test('newChange: assigns and records governance level in .openspec.yaml', () => {
  const repo = tmpRepo();
  const slug = newChange('drop table customer_accounts and purge data', { repoRoot: repo, openspec: false });
  const metaPath = path.join(repo, 'openspec', 'changes', slug, '.openspec.yaml');
  const meta = fs.readFileSync(metaPath, 'utf8');
  assert.match(meta, /level:\s*"L3"/, 'should infer L3 for destructive data purge');
  assert.match(meta, /levelReason:/, 'should record levelReason');
});

test('newChange: respects explicit --level override option', () => {
  const repo = tmpRepo();
  const slug = newChange('update readme documentation', { repoRoot: repo, level: 'L2', openspec: false });
  const metaPath = path.join(repo, 'openspec', 'changes', slug, '.openspec.yaml');
  const meta = fs.readFileSync(metaPath, 'utf8');
  assert.match(meta, /level:\s*"L2"/, 'should record explicitly specified L2');
  assert.match(meta, /explicitly specified via --level L2/);
});

test('newChange: --from-issue URL derives change ID from fetched issue title and reuses intake snapshot', () => {
  const repo = tmpRepo();
  let fetchCalls = 0;
  const issueUrl = 'https://github.com/akjamie/guandan/issues/5';
  const opts = {
    repoRoot: repo,
    openspec: false,
    fromIssue: [issueUrl],
    ghRunner: () => {
      fetchCalls += 1;
      return {
        status: 0,
        stdout: JSON.stringify({
          number: 5,
          title: 'Add hand runtime state machine',
          body: 'Implement deterministic hand state transitions.',
          labels: [{ name: 'rules' }],
          url: issueUrl,
          comments: [],
        }),
      };
    },
  };
  const slug = newChange(null, opts);
  assert.equal(slug, 'hand-runtime-state-machine');
  assert.equal(fetchCalls, 1, 'issue prefetch should be reused by intake ingestion');
  assert.equal(opts.resolvedRequirement, 'Add hand runtime state machine');

  const cdir = path.join(repo, 'openspec', 'changes', slug);
  const meta = fs.readFileSync(path.join(cdir, '.openspec.yaml'), 'utf8');
  assert.match(meta, /requirement: "Add hand runtime state machine/);
  assert.doesNotMatch(meta, /requirement: "https:\/\/github/);
  const index = fs.readFileSync(path.join(cdir, 'intake', 'index.yaml'), 'utf8');
  assert.match(index, /title: Add hand runtime state machine/);
  assert.ok(fs.existsSync(path.join(cdir, 'intake', 'issues', '5.md')));
});

test('newChange: CJK-only issue title derives English change ID from issue content', () => {
  const repo = tmpRepo();
  const issueUrl = 'https://github.com/akjamie/guandan/issues/5';
  const slug = newChange(null, {
    repoRoot: repo,
    openspec: false,
    fromIssue: [issueUrl],
    issueFetcher: () => ({
      provider: 'github',
      status: 'fetched',
      title: '[M2] 手牌运行时核心状态机（发牌、回合、出牌/过牌、接风、名次）',
      content: [
        '# [GH-5] [M2] 手牌运行时核心状态机（发牌、回合、出牌/过牌、接风、名次）',
        '- URL: https://github.com/akjamie/guandan/issues/5',
        '- Labels: rules, testing',
        '## Description',
        '在 packages/rules 增加 HandState / HandAction / HandEvent / HandActionResult 与 createHandState / applyHandAction。',
        '出牌通过 validatePlay 校验，状态不可变且可序列化（WeakMap 禁止）。',
      ].join('\n'),
    }),
  });
  assert.equal(slug, 'm2-hand-state-action-event');
  const meta = fs.readFileSync(path.join(repo, 'openspec', 'changes', slug, '.openspec.yaml'), 'utf8');
  assert.match(meta, /requirement: "\[M2\] 手牌运行时核心状态机/);
  assert.doesNotMatch(meta, /https-github-com/);
});

test('newChange: CJK issue with no English content falls back to stable issue reference', () => {
  const repo = tmpRepo();
  const issueUrl = 'https://github.com/akjamie/guandan/issues/5';
  const slug = newChange(null, {
    repoRoot: repo,
    openspec: false,
    fromIssue: [issueUrl],
    issueFetcher: () => ({
      provider: 'github',
      status: 'fetched',
      title: '[M2] 手牌运行时核心状态机（发牌、回合、出牌/过牌、接风、名次）',
      content: '# [GH-5] [M2] 手牌运行时核心状态机\n\n## Description\n\n只有中文描述，没有任何英文技术词。',
    }),
  });
  assert.equal(slug, 'issue-5');
  assert.doesNotMatch(slug, /github|https/);
});



