import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSingleSessionHealPrompt,
  findOutOfScopeHealFiles,
} from '../src/run/single-session.js';

test('buildSingleSessionHealPrompt: includes Impact scope and pre-existing baseline failure guard', () => {
  const prompt = buildSingleSessionHealPrompt({
    slug: 'docs-only',
    exitCode: 1,
    tail: 'FAIL packages/server/test/rooms.test.ts',
    impactPaths: ['docs/design/**', 'packages/server/test/design-docs.test.ts'],
  });
  assert.match(prompt, /docs\/design\/\*\*/);
  assert.match(prompt, /packages\/server\/test\/design-docs\.test\.ts/);
  assert.match(prompt, /DO NOT edit files outside this list/i);
  assert.match(prompt, /pre-existing baseline failure/i);
  assert.match(prompt, /FAIL packages\/server\/test\/rooms\.test\.ts/);
});

test('findOutOfScopeHealFiles: flags runtime files outside Impact envelope while allowing in-scope and metadata files', () => {
  const impactPaths = ['docs/design/**', 'packages/server/test/design-docs.test.ts'];
  const changed = [
    'docs/design/01-system-overview.md',
    'packages/server/test/design-docs.test.ts',
    'openspec/changes/docs-only/tasks.md',
    '.sdd/changes/docs-only/log.txt',
    'packages/server/src/game.ts',
    'packages/web/src/table-page.tsx',
  ];
  assert.deepEqual(
    findOutOfScopeHealFiles(changed, { slug: 'docs-only', impactPaths }),
    ['packages/server/src/game.ts', 'packages/web/src/table-page.tsx'],
  );

  // Empty Impact envelope does not falsely reject files
  assert.deepEqual(findOutOfScopeHealFiles(changed, { slug: 'docs-only', impactPaths: [] }), []);
});

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { collectSingleSessionTargetTests } from '../src/run/single-session.js';
import { resolveTaskTestPlan } from '../src/run/test-plan.js';

test('collectSingleSessionTargetTests: merges changed test files and spec (test:) mappings, filters missing files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-ss-targets-'));
  try {
    fs.mkdirSync(path.join(tmp, 'packages', 'server', 'test'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'packages', 'server', 'test', 'design-docs.test.ts'), 'test\n');
    fs.writeFileSync(path.join(tmp, 'packages', 'server', 'test', 'extra.test.ts'), 'test\n');

    const targets = collectSingleSessionTargetTests({
      repoRoot: tmp,
      specsText: [
        '- [ ] AC1: docs exist (test: packages/server/test/design-docs.test.ts)',
        '- [ ] AC2: missing (test: packages/server/test/does-not-exist.test.ts)',
      ].join('\n'),
      changedFiles: [
        'docs/design/README.md',
        'packages/server/test/design-docs.test.ts',
        'packages/server/test/extra.test.ts',
      ],
    });
    assert.deepEqual(targets, [
      'packages/server/test/design-docs.test.ts',
      'packages/server/test/extra.test.ts',
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveTaskTestPlan: scopes monorepo vitest run to targeted test file', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-ss-plan-'));
  try {
    const pkgDir = path.join(tmp, 'packages', 'server');
    fs.mkdirSync(path.join(pkgDir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'root', scripts: { test: 'npm test --workspaces' } }));
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'server', scripts: { test: 'vitest run' } }));
    fs.writeFileSync(path.join(pkgDir, 'test', 'design-docs.test.ts'), 'test\n');

    const plan = resolveTaskTestPlan({
      repoRoot: tmp,
      worktreePath: tmp,
      baseRef: 'HEAD',
      changedTestFiles: ['packages/server/test/design-docs.test.ts'],
    });
    assert.equal(plan.source, 'workspace-auto');
    assert.equal(plan.steps.length, 1);
    assert.match(plan.steps[0].command, /design-docs\.test\.ts/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

import { applySingleSessionTaskEvidence } from '../src/run/single-session.js';
import { checkTaskEvidence } from '../src/lib/tdd.js';

test('applySingleSessionTaskEvidence: emits per-task verify sub-bullet accepted by checkTaskEvidence and stays idempotent', () => {
  const raw = [
    '# Tasks: ux-social',
    '',
    '- [ ] T1: Implement emote protocol',
    '  - hint paths: `packages/server/src/ws.ts`',
    '- [ ] T2: Already has evidence',
    '  - verify: `packages/web/test/table-emote.test.tsx` -> PASS',
    '',
  ].join('\n');

  const once = applySingleSessionTaskEvidence(raw, 'single-abc123');
  assert.equal(checkTaskEvidence(once).ok, true);
  assert.match(once, /single-abc123.*-> PASS/);
  // Must not duplicate evidence on tasks that already have it
  assert.equal((once.match(/-> PASS/g) || []).length, 2);

  // Idempotent on second run
  const twice = applySingleSessionTaskEvidence(once, 'single-xyz999');
  assert.equal(twice, once);
});
