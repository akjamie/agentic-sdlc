import { matchesAny } from '../lib/policy.js';
import { normalizeRepoRelPath, topologicalOrder } from './tasks-schema.js';
import { computeReadySet } from './ledger.js';

function expandGlobSamples(glob) {
  const g = normalizeRepoRelPath(glob);
  const samples = [g];
  if (g.includes('*')) {
    samples.push(
      g.replace(/\*\*/g, '__A__/__B__').replace(/\*/g, '__X__'),
      g.replace(/\*\*/g, '__A__').replace(/\*/g, '__Y__')
    );
  }
  return samples;
}

/**
 * Conservative path-pattern intersection check between two scope arrays.
 * Used only as a conservative scheduling signal to avoid concurrent edits
 * to overlapping files; does not block non-overlapping ready tasks.
 */
export function scopesOverlap(scopeA = [], scopeB = []) {
  const normA = scopeA.map(normalizeRepoRelPath).filter(Boolean);
  const normB = scopeB.map(normalizeRepoRelPath).filter(Boolean);
  if (normA.length === 0 || normB.length === 0) return false;

  for (const a of normA) {
    const samplesA = expandGlobSamples(a);
    for (const s of samplesA) {
      if (matchesAny(s, normB)) return true;
    }
  }
  for (const b of normB) {
    const samplesB = expandGlobSamples(b);
    for (const s of samplesB) {
      if (matchesAny(s, normA)) return true;
    }
  }
  return false;
}

/**
 * Select ready tasks for the current scheduling tick.
 * - Respects `dependsOn` via `computeReadySet`.
 * - Uses deterministic topological order (task.id tie-breaker).
 * - Delays tasks whose `scope` overlaps with running or already-selected tasks,
 *   without serializing non-overlapping ready tasks.
 * - Enforces `concurrency` cap.
 */
export function selectReadyTasks(tasksDoc, state, { concurrency = 1, runningTaskIds = [] } = {}) {
  const { ready, downstreamBlocked } = computeReadySet(state, tasksDoc);
  const topo = topologicalOrder(tasksDoc?.tasks || []);
  const orderIndex = new Map((topo.order || []).map((id, i) => [id, i]));

  const sortedReady = [...ready].sort((a, b) => {
    const ia = orderIndex.get(a) ?? Number.MAX_SAFE_INTEGER;
    const ib = orderIndex.get(b) ?? Number.MAX_SAFE_INTEGER;
    if (ia !== ib) return ia - ib;
    return a < b ? -1 : a > b ? 1 : 0;
  });

  const taskById = new Map((tasksDoc?.tasks || []).map((t) => [t.id, t]));
  const activeScopes = runningTaskIds
    .map((id) => taskById.get(id)?.scope || [])
    .filter((s) => s.length > 0);

  const selected = [];
  const delayedByConflict = [];

  for (const taskId of sortedReady) {
    if (runningTaskIds.length + selected.length >= concurrency) break;
    const task = taskById.get(taskId);
    if (!task) continue;

    const conflictsWithActive = activeScopes.some((s) => scopesOverlap(task.scope, s));
    if (conflictsWithActive) {
      delayedByConflict.push(taskId);
      continue;
    }

    selected.push(taskId);
    activeScopes.push(task.scope || []);
  }

  return {
    selected,
    ready: sortedReady,
    delayedByConflict,
    downstreamBlocked,
  };
}
