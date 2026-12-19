import test from 'node:test';
import assert from 'node:assert/strict';
import { selectReadyTasks, scopesOverlap } from '../src/run/scheduler.js';
import { deriveState } from '../src/run/ledger.js';

function readyState(tasksDoc) {
  return deriveState([], tasksDoc);
}

test('DAG scheduler runs non-overlapping scopes concurrently and delays overlapping scopes', () => {
  const doc = {
    tasks: [
      { id: 'T1', title: 'Alpha', ac: ['AC1'], scope: ['packages/alpha/**'], dependsOn: [] },
      { id: 'T2', title: 'Beta', ac: ['AC2'], scope: ['packages/beta/**'], dependsOn: [] },
      { id: 'T3', title: 'Alpha follow-up', ac: ['AC3'], scope: ['packages/alpha/src/a.ts'], dependsOn: [] },
      { id: 'T4', title: 'Shared setup', ac: ['AC4'], scope: ['packages/shared/**'], dependsOn: [] },
    ],
  };
  const state = readyState(doc);
  const first = selectReadyTasks(doc, state, { concurrency: 4, runningTaskIds: [] });
  assert.deepEqual(first.selected, ['T1', 'T2', 'T4']);
  assert.deepEqual(first.delayedByConflict, ['T3']);

  // If a task uses the full repo envelope, it conflicts with every running task.
  assert.equal(scopesOverlap(['packages/**'], ['packages/alpha/src/a.ts']), true);
  assert.equal(scopesOverlap(['packages/alpha/**'], ['packages/beta/**']), false);
});

test('narrow task scopes avoid false serialization seen with full-envelope scopes', () => {
  const narrow = {
    tasks: [
      { id: 'T1', title: 'Alpha', ac: ['AC1'], scope: ['src/alpha/**'], dependsOn: [] },
      { id: 'T2', title: 'Beta', ac: ['AC2'], scope: ['src/beta/**'], dependsOn: [] },
    ],
  };
  const narrowRes = selectReadyTasks(narrow, readyState(narrow), { concurrency: 2, runningTaskIds: [] });
  assert.deepEqual(narrowRes.selected, ['T1', 'T2']);

  const broad = {
    tasks: [
      { id: 'T1', title: 'Alpha', ac: ['AC1'], scope: ['src/**'], dependsOn: [] },
      { id: 'T2', title: 'Beta', ac: ['AC2'], scope: ['src/**'], dependsOn: [] },
    ],
  };
  const broadRes = selectReadyTasks(broad, readyState(broad), { concurrency: 2, runningTaskIds: [] });
  assert.deepEqual(broadRes.selected, ['T1']);
  assert.deepEqual(broadRes.delayedByConflict, ['T2']);
});
