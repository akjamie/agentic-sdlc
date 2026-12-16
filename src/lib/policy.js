import path from 'node:path';
import { exists } from './fs.js';
import { readYaml, parseYaml } from './yaml.js';
import { git } from './git.js';

// Platform-owned strategy file. Loaded from .sdd/policy.yaml (with .sdlc/policy.yaml legacy fallback).
export const POLICY_REL = '.sdd/policy.yaml';
export const LEGACY_POLICY_REL = '.sdlc/policy.yaml';

export function changeLockedPaths(slug) {
  return [`openspec/changes/${slug}/proposal.md`, `openspec/changes/${slug}/specs`];
}

export function changeLockedGlobs(slug) {
  return [`openspec/changes/${slug}/proposal.md`, `openspec/changes/${slug}/specs/**`];
}

export const DEFAULT_POLICY = {
  locked_paths: ['openspec/changes/*/proposal.md', 'openspec/changes/*/specs/**'],
  controlled: ['openspec/changes/*/design.md'],
  fast_path: { allow_paths: ['docs/**'], allow_kinds: [] },
  reviewers: { spec: null, design: null },
  ai_review: { trigger: 'on-ready-and-push', debounce_seconds: 120 },
  staging: {
    max_file_size_mb: 50,
    ignore_patterns: [],
  },
  rollout_mode: {},
  web_search: 'allow',
  language: null,
};

function deepMerge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over ?? {})) {
    const a = base[k];
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && a && typeof a === 'object' && !Array.isArray(a)
      ? deepMerge(a, v) : v;
  }
  return out;
}

export function loadPolicyFromRef(repoRoot, ref) {
  if (!ref) return loadPolicy(repoRoot);
  try {
    for (const rel of [POLICY_REL, LEGACY_POLICY_REL]) {
      const raw = git(['show', `${ref}:${rel}`], repoRoot, { allowFail: true });
      if (raw) return deepMerge(DEFAULT_POLICY, parseYaml(raw) ?? {});
    }
    return { ...DEFAULT_POLICY };
  } catch {
    return { ...DEFAULT_POLICY };
  }
}

export function loadPolicy(repoRoot, { baseRef } = {}) {
  if (baseRef) return loadPolicyFromRef(repoRoot, baseRef);
  for (const rel of [POLICY_REL, LEGACY_POLICY_REL]) {
    const p = path.join(repoRoot, rel);
    if (!exists(p)) continue;
    try {
      return deepMerge(DEFAULT_POLICY, readYaml(p) ?? {});
    } catch {
      return { ...DEFAULT_POLICY };
    }
  }
  return { ...DEFAULT_POLICY };
}

// Gitignore-style glob: * = within a segment, ** = across segments.
export function globToRe(glob) {
  const s = String(glob)
    .replace(/[.+^${}()|[\]\\?]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '.*');
  return new RegExp(`^${s}$`);
}

export function matchesAny(p, globs = []) {
  return globs.some((g) => globToRe(g).test(p));
}

// rollout_mode: checkName -> 'block' | 'advisory'. Missing => block.
export function isAdvisory(policy, checkName) {
  return policy?.rollout_mode?.[checkName] === 'advisory';
}

// Web-search policy egress guard: enabled by default ('allow'), blocked only when explicitly 'deny'.
export function canWebSearch(policy) {
  return policy?.web_search !== 'deny';
}
