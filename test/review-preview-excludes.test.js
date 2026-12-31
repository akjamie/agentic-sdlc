import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REVIEW_PREVIEW_EXCLUDES } from '../src/run/harness.js';

test('REVIEW_PREVIEW_EXCLUDES drops noisy change metadata & lockfiles but never hides specs, design, source, or tests', () => {
  for (const expected of [
    ':(exclude)package-lock.json',
    ':(exclude)openspec/changes/*/risk-history.jsonl',
    ':(exclude)openspec/changes/*/risk-assessment.yaml',
    ':(exclude)openspec/changes/*/intake/**',
    ':(exclude)openspec/changes/*/explore.md',
    ':(exclude)openspec/changes/*/clarifications.md',
  ]) {
    assert.ok(REVIEW_PREVIEW_EXCLUDES.includes(expected), `missing exclude ${expected}`);
  }

  for (const mustKeep of ['specs', 'proposal.md', 'design.md', 'tasks.md', '.openspec.yaml', 'src', 'test']) {
    assert.ok(
      !REVIEW_PREVIEW_EXCLUDES.some((p) => p.includes(mustKeep)),
      `must not exclude ${mustKeep}`,
    );
  }
});
