import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  buildDeterministicTestCacheKey,
  buildReviewCacheKey,
  readCachedTestResult,
  writeCachedTestResult,
  formatDuration,
  formatPhaseTimings,
} from '../src/run/test-cache.js';

test('test-cache: deterministic key isolates scope, commandHash, treeSha, and runtime env', () => {
  const base = { treeSha: 'abc123', commandHash: 'sha256:1', scope: 'scoped', nodeVersion: 'v22.0.0', platform: 'win32', arch: 'x64' };
  const kBase = buildDeterministicTestCacheKey(base);
  assert.equal(kBase, buildDeterministicTestCacheKey({ ...base }));
  assert.notEqual(kBase, buildDeterministicTestCacheKey({ ...base, scope: 'full' }));
  assert.notEqual(kBase, buildDeterministicTestCacheKey({ ...base, commandHash: 'sha256:2' }));
  assert.notEqual(kBase, buildDeterministicTestCacheKey({ ...base, treeSha: 'def456' }));
  assert.notEqual(kBase, buildDeterministicTestCacheKey({ ...base, nodeVersion: 'v20.0.0' }));
});

test('test-cache: review key isolates reviewModel, reviewHarness, skillHash, and treeSha', () => {
  const base = { treeSha: 'abc123', reviewHarness: 'opencode', reviewModel: 'glm-5.3-flash', skillHash: 'sha256:a' };
  const kBase = buildReviewCacheKey(base);
  assert.equal(kBase, buildReviewCacheKey({ ...base }));
  assert.notEqual(kBase, buildReviewCacheKey({ ...base, reviewModel: 'claude-sonnet' }));
  assert.notEqual(kBase, buildReviewCacheKey({ ...base, reviewHarness: 'claude' }));
  assert.notEqual(kBase, buildReviewCacheKey({ ...base, skillHash: 'sha256:b' }));
  assert.notEqual(kBase, buildReviewCacheKey({ ...base, treeSha: 'def456' }));
});

test('test-cache: caches ONLY passing results and never caches failures', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-tcache-'));
  try {
    const key = buildDeterministicTestCacheKey({ treeSha: 't1', commandHash: 'c1', scope: 'scoped' });
    assert.equal(readCachedTestResult(tmp, key), null);

    // Failures must never be cached
    assert.equal(writeCachedTestResult(tmp, key, { passed: false, scope: 'scoped' }), null);
    assert.equal(readCachedTestResult(tmp, key), null);

    // Passing results are stored and retrieved
    const written = writeCachedTestResult(tmp, key, {
      passed: true,
      scope: 'scoped',
      treeSha: 't1',
      commandHash: 'c1',
      reportDigest: 'sha256:ok',
    });
    assert.ok(written && fs.existsSync(written));
    const hit = readCachedTestResult(tmp, key);
    assert.ok(hit);
    assert.equal(hit.passed, true);
    assert.equal(hit.scope, 'scoped');
    assert.equal(hit.reportDigest, 'sha256:ok');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('formatPhaseTimings: renders concise phase timing breakdown', () => {
  assert.equal(formatDuration(22000), '22s');
  assert.equal(formatDuration(60000), '1m');
  assert.equal(formatDuration(310000), '5m10s');
  const line = formatPhaseTimings(
    { implMs: 310000, testsMs: 0, testsLabel: 'cached', healMs: 0, reviewMs: 290000 },
    600000,
  );
  assert.equal(line, 'impl=5m10s | tests=0s (cached) | review=4m50s | total=10m');
});
