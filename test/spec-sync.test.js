import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runLint } from '../src/commands/lint.js';
import { syncSpecFromPr } from '../src/commands/new.js';

function makeSpecRepo(slug, clarText) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-spec-sync-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'README.md'), '# Repo\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'init main'], { cwd: repo });
  execFileSync('git', ['checkout', '-b', 'feat/' + slug], { cwd: repo });

  const cdir = path.join(repo, 'openspec', 'changes', slug);
  fs.mkdirSync(path.join(cdir, 'specs', 'refund'), { recursive: true });
  fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'schema: agentic-repo-change\nlevel: L2\nstatus: draft\n');
  fs.writeFileSync(path.join(cdir, 'explore.md'), '# Explore\n');
  fs.writeFileSync(path.join(cdir, 'proposal.md'), '## Why\nRefund flow.\n## What Changes\nAdd refund.\n## Capabilities\n- refund\n## Impact\n- api\n');
  fs.writeFileSync(path.join(cdir, 'clarifications.md'), clarText);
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
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
  return { repo, cdir };
}

test('A1 runLint: blocks [OPEN] in normal mode, allows it with allowOpenClarifications (--draft)', () => {
  const { repo } = makeSpecRepo('feat-refund', '## Open questions\n- [OPEN] Q1: 7 or 14 days?\n');
  assert.equal(runLint('feat-refund', { repoRoot: repo, json: true }), 1);
  assert.equal(runLint('feat-refund', { repoRoot: repo, json: true, allowOpenClarifications: true }), 0);
});

test('A1 syncSpecFromPr: promotes Draft PR and attaches asdlc:spec-review only when human replied and [OPEN] is cleared', async () => {
  const { repo, cdir } = makeSpecRepo('feat-refund', '## Open questions\n- [OPEN] Q1: 7 or 14 days?\n');
  const calls = [];
  const forge = {
    fetchThreads: () => ({
      reviewDecision: null,
      warnings: [],
      threads: [],
      issueComments: [{ author: { login: 'tech-lead' }, body: 'Use 14 days.' }],
      reviews: [],
    }),
    markReady: ({ pr }) => calls.push(['markReady', pr]),
    addLabel: ({ pr, label }) => calls.push(['addLabel', pr, label]),
  };

  // Still has [OPEN] -> does NOT promote Draft PR
  await syncSpecFromPr('feat-refund', { repoRoot: repo, fromPr: '7', forge, json: true });
  assert.deepEqual(calls, []);

  // Settle clarifications.md -> promotes Draft PR and attaches asdlc:spec-review
  fs.writeFileSync(path.join(cdir, 'clarifications.md'), '## Open questions\n(none)\n\n## Settled decisions\n- Q1: 14 days\n');
  await syncSpecFromPr('feat-refund', { repoRoot: repo, fromPr: '7', forge, json: true });
  assert.deepEqual(calls, [['markReady', '7'], ['addLabel', '7', 'asdlc:spec-review']]);
});
