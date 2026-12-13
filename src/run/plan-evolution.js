import crypto from 'node:crypto';
import { exists, readText, writeText, ensureDir } from '../lib/fs.js';
import { sddChangeDir, resolveTasksYamlPath } from '../lib/paths.js';
import { parseTasksYaml, validateTasksDag, topologicalOrder } from './tasks-schema.js';
import { loadLedger, appendEvent } from './ledger.js';
import { stringifyYaml } from '../lib/yaml.js';
import { fail } from '../lib/errors.js';

/**
 * M4 controlled plan evolution (SDD §3):
 * tasks.yaml may evolve after a run starts ONLY through explicit, re-validated mutations.
 * Each mutation is appended to the ledger as `plan.evolved` (or `skipped`), and the
 * resulting DAG is re-validated for AC coverage, scope-envelope containment, and DAG
 * legality before the new plan is persisted. Expanding the Impact envelope or
 * adding/removing spec ACs is forbidden (that requires the spec PR track).
 */

function sha256Text(text) {
  return `sha256:${crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')}`;
}

function deepCloneTasks(doc) {
  return {
    version: doc.version ?? 1,
    tasks: (doc.tasks || []).map((t) => ({ ...t, dependsOn: [...(t.dependsOn || [])], ac: [...(t.ac || [])], scope: [...(t.scope || [])] })),
  };
}

/**
 * Apply a set of controlled mutations to the current tasks.yaml and persist + log them.
 *
 * Supported mutation shapes (applied in order):
 * - { type: 'split', taskId, into: [{ id, title, ac, scope }, ...] } — replace a task with
 *   subtasks; each subtask must inherit a non-empty subset of ACs/scope; the original's
 *   dependents are re-pointed to the LAST subtask (subtasks chain in order).
 * - { type: 'add', task: { id, title, ac, scope, dependsOn } } — insert a new task.
 * - { type: 'deps', taskId, addDependsOn: [ids] } — add dependency edges only (never remove).
 * - { type: 'scope', taskId, addScope: [globs] } — narrow/extend a task's scope, still within envelope.
 * - { type: 'skip', taskId, reason } — conditionally skip a task (ACs must remain covered elsewhere);
 *   emits a `skipped` ledger event and removes the task from the active DAG.
 *
 * Returns { ok, doc, errors, events } — on failure nothing is written.
 */
export function applyPlanEvolution({
  repoRoot,
  slug,
  mutations = [],
  specAcs = [],
  impactPaths = [],
  runId = null,
} = {}) {
  const tasksYamlPath = resolveTasksYamlPath(repoRoot, slug);
  if (!exists(tasksYamlPath)) {
    fail(`'${slug}' missing tasks.yaml`, { code: 'TASKS_YAML_MISSING' });
  }

  const parsed = parseTasksYaml(readText(tasksYamlPath));
  if (!parsed.ok) {
    fail(`Invalid tasks.yaml for '${slug}': ${parsed.errors.join('; ')}`, { code: 'TASKS_YAML_INVALID' });
  }

  let doc = deepCloneTasks(parsed.doc);
  const events = [];

  for (const mut of mutations) {
    const m = mut || {};
    if (m.type === 'split') {
      const target = doc.tasks.find((t) => t.id === m.taskId);
      if (!target) return { ok: false, doc, errors: [`split: unknown task '${m.taskId}'`], events };
      const into = Array.isArray(m.into) ? m.into : [];
      if (into.length < 2) return { ok: false, doc, errors: [`split: '${m.taskId}' needs >= 2 subtasks`], events };
      const subIds = into.map((s) => String(s.id || '').trim());
      if (subIds.some((id) => !id)) return { ok: false, doc, errors: [`split: all subtasks need ids`], events };
      if (new Set(subIds).size !== subIds.length) return { ok: false, doc, errors: [`split: duplicate subtask ids`], events };
      for (const s of into) {
        if (!Array.isArray(s.ac) || s.ac.length === 0) return { ok: false, doc, errors: [`split: subtask '${s.id}' needs a non-empty ac list`], events };
        if (!Array.isArray(s.scope) || s.scope.length === 0) return { ok: false, doc, errors: [`split: subtask '${s.id}' needs a non-empty scope list`], events };
      }
      const coveredAc = new Set(into.flatMap((s) => s.ac));
      for (const ac of target.ac || []) {
        if (!coveredAc.has(ac)) return { ok: false, doc, errors: [`split: subtasks must collectively cover AC '${ac}' of '${m.taskId}'`], events };
      }
      const subTasks = into.map((s, i) => ({
        id: s.id,
        title: s.title || `${target.title} (part ${i + 1})`,
        ac: [...s.ac],
        scope: [...s.scope],
        dependsOn: i === 0 ? [...(target.dependsOn || [])] : [subIds[i - 1]],
      }));
      const rest = doc.tasks.filter((t) => t.id !== m.taskId);
      // Downstream dependents must wait for the WHOLE split, i.e. the last subtask
      // (subtasks are chained in order).
      const lastSubId = subIds[subIds.length - 1];
      doc.tasks = rest.map((t) => ((t.dependsOn || []).includes(m.taskId)
        ? {
          ...t,
          dependsOn: [...new Set(t.dependsOn.flatMap((d) => (d === m.taskId ? [lastSubId] : [d])))],
        }
        : t));
      doc.tasks.push(...subTasks);
      events.push({ type: 'plan.evolved', taskId: m.taskId, payload: { reason: `split_into_${subIds.join(',')}` } });
    } else if (m.type === 'add') {
      const t = m.task;
      if (!t || !String(t.id || '').trim() || doc.tasks.some((x) => x.id === t.id)) {
        return { ok: false, doc, errors: [`add: task '${t?.id}' missing id or duplicate`], events };
      }
      if (!Array.isArray(t.ac) || t.ac.length === 0) return { ok: false, doc, errors: [`add: '${t.id}' needs ac`], events };
      if (!Array.isArray(t.scope) || t.scope.length === 0) return { ok: false, doc, errors: [`add: '${t.id}' needs scope`], events };
      doc.tasks.push({
        id: String(t.id).trim(),
        title: t.title || t.id,
        ac: [...t.ac],
        scope: [...t.scope],
        dependsOn: [...(t.dependsOn || [])],
      });
      events.push({ type: 'plan.evolved', taskId: t.id, payload: { reason: 'added_fix_task' } });
    } else if (m.type === 'deps') {
      const target = doc.tasks.find((t) => t.id === m.taskId);
      if (!target) return { ok: false, doc, errors: [`deps: unknown task '${m.taskId}'`], events };
      const added = (m.addDependsOn || []).filter((d) => d !== target.id && !(target.dependsOn || []).includes(d));
      target.dependsOn = [...(target.dependsOn || []), ...added];
      events.push({ type: 'plan.evolved', taskId: m.taskId, payload: { reason: `added_deps_${added.join(',')}` } });
    } else if (m.type === 'scope') {
      const target = doc.tasks.find((t) => t.id === m.taskId);
      if (!target) return { ok: false, doc, errors: [`scope: unknown task '${m.taskId}'`], events };
      const added = (m.addScope || []).filter((s) => !(target.scope || []).includes(s));
      target.scope = [...(target.scope || []), ...added];
      events.push({ type: 'plan.evolved', taskId: m.taskId, payload: { reason: `scope_added_${added.join(',')}` } });
    } else if (m.type === 'skip') {
      const target = doc.tasks.find((t) => t.id === m.taskId);
      if (!target) return { ok: false, doc, errors: [`skip: unknown task '${m.taskId}'`], events };
      // Bridge downstream dependents onto the skipped task's own prerequisites so no
      // dangling dependsOn edge remains (deduped, self-edges dropped).
      const inheritedDeps = [...(target.dependsOn || [])];
      doc.tasks = doc.tasks
        .filter((t) => t.id !== m.taskId)
        .map((t) => ((t.dependsOn || []).includes(m.taskId)
          ? {
            ...t,
            dependsOn: [...new Set(t.dependsOn.flatMap((d) => (d === m.taskId ? inheritedDeps : [d])))].filter((d) => d !== t.id),
          }
          : t));
      events.push({ type: 'skipped', taskId: m.taskId, payload: { reason: m.reason || 'conditional_skip' } });
    } else {
      return { ok: false, doc, errors: [`unknown mutation type '${m.type}'`], events };
    }
  }

  const dagCheck = validateTasksDag(doc, { specAcs, impactPaths });
  if (!dagCheck.ok) {
    return { ok: false, doc, errors: dagCheck.errors, events };
  }

  const yamlText = stringifyYaml(doc);
  ensureDir(sddChangeDir(repoRoot, slug));
  writeText(tasksYamlPath, yamlText);

  const appended = [];
  for (const ev of events) {
    appended.push(appendEvent(repoRoot, slug, { runId, type: ev.type, taskId: ev.taskId, payload: ev.payload }));
  }

  return { ok: true, doc, errors: [], events: appended, order: topologicalOrder(doc.tasks).order };
}

/**
 * Compute Track B advisory plan drift between the plan snapshot recorded at run start
 * (`.sdd` ledger `plan.snapshot` planHash) and the current tasks.yaml. Also surfaces
 * every `plan.evolved` / `skipped` ledger event as the drift log for final PR human review.
 */
export function computePlanDrift(repoRoot, slug, currentTasksDoc = null) {
  let events = [];
  try {
    events = loadLedger(repoRoot, slug);
  } catch {
    return { tracked: false, drifted: false, planHash: null, currentHash: null, evolved: [], skipped: [], error: 'ledger_tampered_or_missing' };
  }

  let planHash = null;
  const evolved = [];
  const skipped = [];
  for (const ev of events) {
    if (ev.type === 'plan.snapshot') planHash = ev.payload?.planHash || planHash;
    if (ev.type === 'plan.evolved') evolved.push(ev);
    if (ev.type === 'skipped') skipped.push(ev);
  }

  let currentHash = null;
  const tasksYamlPath = resolveTasksYamlPath(repoRoot, slug);
  if (exists(tasksYamlPath)) {
    currentHash = sha256Text(readText(tasksYamlPath));
  } else if (currentTasksDoc) {
    currentHash = sha256Text(stringifyYaml(currentTasksDoc));
  }

  return {
    tracked: Boolean(planHash),
    drifted: Boolean(planHash && currentHash && planHash !== currentHash),
    planHash,
    currentHash,
    evolved,
    skipped,
  };
}

/**
 * Human-readable Track B plan-drift summary surfaced for the final PR human review.
 */
export function renderPlanDriftSummary(drift) {
  const lines = ['Track B plan-drift advisory (final PR human review):'];
  if (!drift.tracked) {
    lines.push('  - No plan snapshot recorded yet (plan drift tracking starts on the first run).');
    return lines.join('\n');
  }
  if (!drift.drifted) {
    lines.push('  - tasks.yaml matches the plan snapshot recorded at run start (no drift).');
    return lines.join('\n');
  }
  lines.push('  - tasks.yaml DAG DIFFERS from the plan snapshot recorded at run start.');
  lines.push(`  - snapshot: ${drift.planHash ? drift.planHash.slice(0, 16) : 'n/a'} / current: ${drift.currentHash ? drift.currentHash.slice(0, 16) : 'n/a'}`);
  lines.push(`  - plan.evolved events: ${drift.evolved.length}${drift.evolved.length ? ` (${drift.evolved.map((e) => `${e.taskId || '?'}:${e.payload?.reason || ''}`).join(', ')})` : ''}`);
  lines.push(`  - skipped events: ${drift.skipped.length}${drift.skipped.length ? ` (${drift.skipped.map((e) => `${e.taskId}:${e.payload?.reason || ''}`).join(', ')})` : ''}`);
  lines.push('  - Confirm the evolved plan still satisfies every spec AC and stays within the Impact envelope before merging.');
  return lines.join('\n');
}
