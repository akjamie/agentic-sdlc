import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { exists, ensureDir, readText, writeText } from '../lib/fs.js';
import { git } from '../lib/git.js';

function sha256(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

export function getTreeSha(repoRoot, ref = 'HEAD') {
  const tree = git(['rev-parse', `${ref}^{tree}`], repoRoot, { allowFail: true });
  return tree ? tree.trim() : null;
}

/**
 * Deterministic test cache key.
 * Independent of which LLM authored the code, because deterministic test runners
 * depend only on tree contents, command, scope, and runtime environment.
 */
export function buildDeterministicTestCacheKey({
  treeSha,
  commandHash,
  scope = 'full',
  nodeVersion = process.version,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const payload = JSON.stringify({
    kind: 'deterministic_test',
    treeSha: String(treeSha || ''),
    commandHash: String(commandHash || ''),
    scope: String(scope || 'full'),
    nodeVersion: String(nodeVersion || ''),
    platform: String(platform || ''),
    arch: String(arch || ''),
  });
  return sha256(payload);
}

/**
 * Model-scoped independent review cache key (Player != Referee).
 * Changing reviewHarness, reviewModel, skillHash, or treeSha invalidates the cache.
 */
export function buildReviewCacheKey({
  treeSha,
  reviewHarness,
  reviewModel,
  skillHash,
} = {}) {
  const payload = JSON.stringify({
    kind: 'independent_review',
    treeSha: String(treeSha || ''),
    reviewHarness: String(reviewHarness || ''),
    reviewModel: String(reviewModel || ''),
    skillHash: String(skillHash || ''),
  });
  return sha256(payload);
}

function cacheFilePath(repoRoot, key) {
  return path.join(repoRoot, '.sdd', 'cache', 'test-results', `${key}.json`);
}

export function readCachedTestResult(repoRoot, key) {
  if (!repoRoot || !key) return null;
  const p = cacheFilePath(repoRoot, key);
  if (!exists(p)) return null;
  try {
    const parsed = JSON.parse(readText(p));
    if (!parsed || parsed.passed !== true || parsed.key !== key) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Persist ONLY passing deterministic test results.
 * Never caches failures so fixes and flaky retries always re-execute.
 */
export function writeCachedTestResult(repoRoot, key, entry = {}) {
  if (!repoRoot || !key || entry.passed !== true) return null;
  const p = cacheFilePath(repoRoot, key);
  ensureDir(path.dirname(p));
  const record = {
    key,
    passed: true,
    scope: entry.scope || 'full',
    treeSha: entry.treeSha || null,
    commandHash: entry.commandHash || null,
    reportDigest: entry.reportDigest || null,
    cachedAt: new Date().toISOString(),
  };
  writeText(p, `${JSON.stringify(record, null, 2)}\n`);
  return p;
}

export function formatDuration(ms) {
  const totalSec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return s === 0 ? `${m}m` : `${m}m${s}s`;
}

export function formatPhaseTimings(phases = {}, totalMs = 0) {
  const parts = [];
  if (phases.implMs > 0) parts.push(`impl=${formatDuration(phases.implMs)}`);
  if (phases.testsMs >= 0 && phases.testsLabel) parts.push(`tests=${formatDuration(phases.testsMs)} (${phases.testsLabel})`);
  else if (phases.testsMs > 0) parts.push(`tests=${formatDuration(phases.testsMs)}`);
  if (phases.healMs > 0) parts.push(`heal=${formatDuration(phases.healMs)}`);
  if (phases.reviewMs > 0) parts.push(`review=${formatDuration(phases.reviewMs)}`);
  parts.push(`total=${formatDuration(totalMs)}`);
  return parts.join(' | ');
}
