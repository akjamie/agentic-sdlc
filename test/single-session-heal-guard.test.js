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
