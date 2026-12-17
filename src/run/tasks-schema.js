import fs from 'node:fs';
import path from 'node:path';
import { parseYaml } from '../lib/yaml.js';
import { matchesAny } from '../lib/policy.js';

const AC_ID_RE = /^AC\d+$/;

export function normalizeRepoRelPath(p) {
  return String(p ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function hasBracePattern(p) {
  return /[{}]/.test(p);
}

function isBroadWildcard(p) {
  if (!/[*?[]/.test(p)) return false;
  const staticPrefix = globStaticPrefix(p);
  const segments = staticPrefix ? staticPrefix.split('/').filter(Boolean) : [];
  return segments.length < 2;
}

/**
 * Extract `paths` YAML block from `## Impact` section in proposal.md.
 */
export function parseImpactPaths(proposalText) {
  const text = String(proposalText ?? '');
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s+Impact\s*$/i.test(l));
  if (start < 0) {
    return { found: false, sectionFound: false, paths: [], error: 'proposal.md is missing `## Impact` section' };
  }

  const sectionLines = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i])) break;
    sectionLines.push(lines[i]);
  }
  const sectionText = sectionLines.join('\n');
  const yamlMatch = sectionText.match(/```ya?ml\s*\r?\n([\s\S]*?)```/i);
  if (!yamlMatch) {
    return { found: false, sectionFound: true, paths: [], error: '`## Impact` must contain a ```yaml paths block' };
  }

  let parsed;
  try {
    parsed = parseYaml(yamlMatch[1]);
  } catch (err) {
    return { found: true, sectionFound: true, paths: [], error: `invalid YAML in \`## Impact\`: ${err.message}` };
  }

  if (!parsed || !Array.isArray(parsed.paths) || parsed.paths.length === 0) {
    return { found: true, sectionFound: true, paths: [], error: '`## Impact` YAML block must define a non-empty `paths:` list' };
  }

  const paths = parsed.paths.map(normalizeRepoRelPath);
  return { found: true, sectionFound: true, paths, error: null };
}

function globStaticPrefix(glob) {
  const norm = normalizeRepoRelPath(glob);
  const idx = norm.search(/[*?[{]/);
  if (idx < 0) return norm;
  const prefix = norm.slice(0, idx).replace(/\/+$/, '');
  return prefix;
}

function isGreenfieldRepo(repoRoot) {
  try {
    const ignored = new Set(['openspec', 'graphify-out', 'node_modules']);
    const entries = fs.readdirSync(repoRoot, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ignored.has(ent.name)) continue;
      if (ent.isDirectory()) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function hasExistingAncestorDir(repoRoot, fullPrefix) {
  const rootResolved = path.resolve(repoRoot);
  let cur = path.resolve(fullPrefix);
  while (cur.length > rootResolved.length && cur.startsWith(rootResolved + path.sep)) {
    if (fs.existsSync(cur)) return true;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

/**
 * Validate Impact envelope paths against syntax, broad-glob policy, parent dir existence,
 * and spec (test: <path>) coverage.
 */
export function validateImpactEnvelope(paths, { repoRoot = null, policy = null, specTestPaths = [] } = {}) {
  const errors = [];
  if (!Array.isArray(paths) || paths.length === 0) {
    return { ok: false, errors: ['Impact envelope `paths` must be a non-empty array'] };
  }

  const allowedBroad = new Set((policy?.impact?.allow_broad_globs || []).map(normalizeRepoRelPath));
  const greenfield = repoRoot ? isGreenfieldRepo(repoRoot) : false;

  for (const raw of paths) {
    const p = normalizeRepoRelPath(raw);
    if (!p) {
      errors.push('Impact envelope contains an empty path');
      continue;
    }
    if (p.startsWith('/') || /^[a-zA-Z]:/.test(p) || p.split('/').includes('..')) {
      errors.push(`Impact path '${p}' must be repo-relative without '..' or drive prefix`);
      continue;
    }
    if (hasBracePattern(p)) {
      errors.push(`Impact path '${p}' contains brace expansion '{...}' which is not supported`);
      continue;
    }
    if (isBroadWildcard(p) && !allowedBroad.has(p)) {
      errors.push(`Impact path '${p}' is too broad and forbidden by default (specify at least two path segments like 'src/module/**' or allow in policy)`);
      continue;
    }

    if (repoRoot && !greenfield) {
      const staticPrefix = globStaticPrefix(p);
      if (staticPrefix) {
        const fullPrefix = path.resolve(repoRoot, staticPrefix);
        // Allow nested new subdirectories under an existing top-level directory (e.g. docs/milestones/x.md)
        // or dot-directories (e.g. .github/workflows/ci.yml), while catching typos at the top level.
        const topSeg = staticPrefix.split('/')[0];
        if (staticPrefix.includes('/') && !topSeg.startsWith('.') && !hasExistingAncestorDir(repoRoot, fullPrefix)) {
          errors.push(`Impact path '${p}' does not reside under an existing parent directory`);
        }
      }
    }
  }

  for (const rawTest of specTestPaths) {
    const tp = normalizeRepoRelPath(rawTest);
    if (!tp) continue;
    if (!matchesAny(tp, paths)) {
      errors.push(`Spec test mapping '${tp}' is outside the declared Impact envelope`);
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Check if a child glob/path is contained within any parent glob in `envelope`.
 */
export function isScopeWithinEnvelope(scopeGlob, envelope = []) {
  const norm = normalizeRepoRelPath(scopeGlob);
  if (!norm) return false;
  if (matchesAny(norm, envelope)) return true;

  // Handle glob-in-glob containment, e.g. `src/payments/sub/**` within `src/payments/**`
  const sample = norm
    .replace(/\*\*/g, '__SAMPLE_DIR__/__SAMPLE_FILE__')
    .replace(/\*/g, '__SAMPLE__');
  return matchesAny(sample, envelope);
}

/**
 * Parse and structurally validate `tasks.yaml`.
 */
export function parseTasksYaml(yamlText) {
  let doc;
  try {
    doc = parseYaml(String(yamlText ?? ''));
  } catch (err) {
    return { ok: false, doc: null, errors: [`Invalid tasks.yaml YAML: ${err.message}`] };
  }

  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.tasks) || doc.tasks.length === 0) {
    return { ok: false, doc: null, errors: ['tasks.yaml must contain a non-empty `tasks` array'] };
  }

  const errors = [];
  const tasks = doc.tasks.map((t, idx) => {
    if (!t || typeof t !== 'object') {
      errors.push(`tasks[${idx}] must be an object`);
      return null;
    }
    if (t.tokenBudget !== undefined || t.token_budget !== undefined) {
      errors.push(`task '${t.id || idx}' must not define tokenBudget (managed by harness)`);
    }
    const id = String(t.id ?? '').trim();
    if (!id || /\s/.test(id)) {
      errors.push(`tasks[${idx}] has invalid or missing id '${t.id}'`);
    }
    const dependsOn = Array.isArray(t.dependsOn)
      ? t.dependsOn.map((d) => String(d).trim()).filter(Boolean)
      : (t.dependsOn === undefined ? [] : null);
    if (dependsOn === null) {
      errors.push(`task '${id || idx}' dependsOn must be an array`);
    }
    const acList = Array.isArray(t.ac)
      ? t.ac.map((a) => String(a).trim())
      : (t.ac ? [String(t.ac).trim()] : []);
    const scope = Array.isArray(t.scope)
      ? t.scope.map(normalizeRepoRelPath).filter(Boolean)
      : [];

    return {
      id,
      title: String(t.title ?? id).trim(),
      dependsOn: dependsOn || [],
      ac: acList,
      scope,
      timeoutMs: t.timeoutMs === undefined || t.timeoutMs === null ? null : Number(t.timeoutMs),
      maxIterations: t.maxIterations === undefined || t.maxIterations === null ? null : Number(t.maxIterations),
    };
  }).filter(Boolean);

  return {
    ok: errors.length === 0,
    doc: { version: doc.version ?? 1, tasks },
    errors,
  };
}

/**
 * Deterministic topological sort with task.id tie-breaking.
 * Also detects cycles and returns `{ ok, order, cycle }`.
 */
export function topologicalOrder(tasks = []) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const inDegree = new Map();
  const dependents = new Map();

  for (const t of tasks) {
    inDegree.set(t.id, 0);
    dependents.set(t.id, []);
  }

  for (const t of tasks) {
    for (const dep of t.dependsOn || []) {
      if (!byId.has(dep)) continue;
      inDegree.set(t.id, (inDegree.get(t.id) || 0) + 1);
      dependents.get(dep).push(t.id);
    }
  }

  const ready = [...inDegree.entries()]
    .filter(([, deg]) => deg === 0)
    .map(([id]) => id)
    .sort();

  const order = [];
  while (ready.length > 0) {
    const id = ready.shift();
    order.push(id);
    for (const child of dependents.get(id) || []) {
      const next = inDegree.get(child) - 1;
      inDegree.set(child, next);
      if (next === 0) {
        ready.push(child);
        ready.sort();
      }
    }
  }

  if (order.length !== tasks.length) {
    const remaining = tasks.filter((t) => !order.includes(t.id)).map((t) => t.id);
    return { ok: false, order, cycle: remaining };
  }

  return { ok: true, order, cycle: null };
}

/**
 * Validate a parsed tasksDoc against DAG rules, AC coverage, and Impact envelope.
 */
export function validateTasksDag(tasksDoc, { specAcs = [], impactPaths = [] } = {}) {
  const errors = [];
  const tasks = tasksDoc?.tasks || [];
  const seenIds = new Set();

  for (const t of tasks) {
    if (seenIds.has(t.id)) {
      errors.push(`Duplicate task id '${t.id}'`);
    }
    seenIds.add(t.id);

    if (t.timeoutMs != null && (!Number.isFinite(t.timeoutMs) || t.timeoutMs <= 0)) {
      errors.push(`Task '${t.id}' has invalid timeoutMs`);
    }
    if (t.maxIterations != null && (!Number.isInteger(t.maxIterations) || t.maxIterations <= 0)) {
      errors.push(`Task '${t.id}' has invalid maxIterations`);
    }
    if (!Array.isArray(t.scope) || t.scope.length === 0) {
      errors.push(`Task '${t.id}' must declare a non-empty \`scope\` list`);
    } else {
      for (const s of t.scope) {
        if (hasBracePattern(s)) {
          errors.push(`Task '${t.id}' scope '${s}' contains brace expansion '{...}' which is not supported`);
        }
      }
    }
    if (!Array.isArray(t.ac) || t.ac.length === 0) {
      errors.push(`Task '${t.id}' must reference at least one AC (e.g. AC1)`);
    } else {
      for (const acId of t.ac) {
        if (!AC_ID_RE.test(acId)) {
          errors.push(`Task '${t.id}' has invalid AC format '${acId}' (expected AC<n>, e.g. AC4)`);
        }
      }
    }
  }

  for (const t of tasks) {
    for (const dep of t.dependsOn || []) {
      if (dep === t.id) {
        errors.push(`Task '${t.id}' cannot depend on itself`);
      } else if (!seenIds.has(dep)) {
        errors.push(`Task '${t.id}' dependsOn unknown task '${dep}'`);
      }
    }
  }

  const topo = topologicalOrder(tasks);
  if (!topo.ok) {
    errors.push(`DAG contains a dependency cycle involving: ${topo.cycle.join(', ')}`);
  }

  if (Array.isArray(specAcs) && specAcs.length > 0) {
    const specAcSet = new Set(specAcs.map((a) => (typeof a === 'string' ? a : a.id)));
    const coveredAcs = new Set();
    for (const t of tasks) {
      for (const acId of t.ac || []) {
        if (!specAcSet.has(acId)) {
          errors.push(`Task '${t.id}' references fabricated/unknown AC '${acId}' not present in specs`);
        } else {
          coveredAcs.add(acId);
        }
      }
    }
    for (const specAc of specAcSet) {
      if (!coveredAcs.has(specAc)) {
        errors.push(`Spec acceptance criterion '${specAc}' is not covered by any task in tasks.yaml`);
      }
    }
  }

  if (Array.isArray(impactPaths) && impactPaths.length > 0) {
    for (const t of tasks) {
      for (const s of t.scope || []) {
        if (!isScopeWithinEnvelope(s, impactPaths)) {
          errors.push(`Task '${t.id}' scope '${s}' exceeds Impact envelope`);
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    order: topo.ok ? topo.order : [],
  };
}

/**
 * Render read-only tasks.md projection from tasks.yaml + derived ledger state.
 */
export function renderTasksMdProjection(slug, tasksDoc, derivedState = null) {
  const lines = [
    `# Tasks: ${slug}`,
    '',
    '> [READ-ONLY PROJECTION] Auto-generated from `tasks.yaml` and `runner-events.jsonl`. Do not edit manually.',
    '',
  ];

  const taskStates = derivedState?.tasks || {};
  for (const t of tasksDoc?.tasks || []) {
    const st = taskStates[t.id] || { status: 'pending' };
    const checked = st.status === 'done' ? 'x' : ' ';
    const acLabel = t.ac?.length ? ` [${t.ac.join(', ')}]` : '';
    const depLabel = t.dependsOn?.length ? ` (dependsOn: ${t.dependsOn.join(', ')})` : '';
    lines.push(`- [${checked}] ${t.id} [IMPL] ${t.title}${acLabel}${depLabel}`);
    if (st.status && st.status !== 'pending') {
      lines.push(`  - status: ${st.status}`);
    }
    if (st.redCommit || st.greenCommit) {
      lines.push(`  - evidence: red=${st.redCommit || 'none'} green=${st.greenCommit || 'none'} -> ${st.status === 'done' ? 'PASS' : st.status.toUpperCase()}`);
    }
    if (st.reason) {
      lines.push(`  - reason: ${st.reason}`);
    }
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

/**
 * Synchronize checkboxes in an existing native OpenSpec `tasks.md` bidirectionally
 * from derived ledger state without altering its OpenSpec Markdown format.
 */
export function syncNativeTasksMdCheckboxes(tasksMdText, tasksDoc, derivedState = null) {
  const doneAcs = new Set();
  const doneIds = new Set();
  const notDoneAcs = new Set();
  const notDoneIds = new Set();
  const taskStates = derivedState?.tasks || {};
  for (const t of tasksDoc?.tasks || []) {
    if (taskStates[t.id]?.status === 'done') {
      doneIds.add(t.id);
      for (const ac of t.ac || []) doneAcs.add(ac);
    } else {
      notDoneIds.add(t.id);
      for (const ac of t.ac || []) notDoneAcs.add(ac);
    }
  }

  return String(tasksMdText ?? '')
    .split(/\r?\n/)
    .map((line) => {
      const m = line.match(/^(\s*-\s+)\[([ xX])\]/);
      if (!m) return line;
      const acMatches = line.match(/\bAC\d+\b/g) || [];
      const allAcsDone = acMatches.length > 0 && acMatches.every((ac) => doneAcs.has(ac) && !notDoneAcs.has(ac));
      const anyAcNotDone = acMatches.some((ac) => notDoneAcs.has(ac));
      const matchesDoneId = [...doneIds].some((id) => new RegExp(`\\b${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(line));
      const matchesNotDoneId = [...notDoneIds].some((id) => new RegExp(`\\b${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(line));

      if ((allAcsDone || matchesDoneId) && !anyAcNotDone && !matchesNotDoneId) {
        return line.replace(/^(\s*-\s+)\[[ xX]\]/, '$1[x]');
      }
      if (anyAcNotDone || matchesNotDoneId) {
        return line.replace(/^(\s*-\s+)\[[ xX]\]/, '$1[ ]');
      }
      return line;
    })
    .join('\n');
}
