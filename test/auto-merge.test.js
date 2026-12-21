import test from 'node:test';
import assert from 'node:assert/strict';
import { decideAutoMerge } from '../src/commands/pr.js';

function assessment(overrides = {}) {
  return {
    risk: { level: 'L1', confidence: 'high', ...(overrides.risk || {}) },
    governance: {
      auto_approval: 'enabled',
      implementation_review: 'ai',
      ...(overrides.governance || {}),
    },
    reason_codes: overrides.reason_codes || [],
  };
}

const base = {
  assessment: assessment(),
  workflowMode: 'auto',
  runnerMode: 'goal',
  isSpec: false,
  prCreated: true,
  prUrl: 'https://github.com/acme/demo/pull/42',
  escalatedInImpl: false,
};

test('auto-merge matrix: only auto + goal + L0/L1 with AI approval is eligible', () => {
  assert.equal(decideAutoMerge(base).eligible, true);

  // auto + guided is human-in-the-loop and must not auto-merge
  assert.deepEqual(decideAutoMerge({ ...base, runnerMode: 'guided' }), {
    eligible: false,
    reason: 'runner_guided',
  });

  // supervised + goal: execution can be goal, merge authority remains human
  assert.deepEqual(
    decideAutoMerge({
      ...base,
      workflowMode: 'supervised',
      assessment: assessment({ governance: { auto_approval: 'disabled', implementation_review: 'ai+human' } }),
    }),
    { eligible: false, reason: 'workflow_supervised' },
  );

  // spec-first + goal: spec/implementation human gates remain
  assert.deepEqual(decideAutoMerge({ ...base, workflowMode: 'spec-first' }), {
    eligible: false,
    reason: 'workflow_spec-first',
  });

  // spec PR never auto-merges
  assert.deepEqual(decideAutoMerge({ ...base, isSpec: true }), {
    eligible: false,
    reason: 'spec_pr',
  });

  // L2/L3 never auto-merge even under auto + goal
  assert.deepEqual(decideAutoMerge({ ...base, assessment: assessment({ risk: { level: 'L2' } }) }), {
    eligible: false,
    reason: 'risk_L2',
  });
  assert.deepEqual(decideAutoMerge({ ...base, assessment: assessment({ risk: { level: 'L3' } }) }), {
    eligible: false,
    reason: 'risk_L3',
  });

  // escalation, low confidence, human review, explicit opt-out
  assert.deepEqual(decideAutoMerge({ ...base, escalatedInImpl: true }), {
    eligible: false,
    reason: 'escalated_in_impl',
  });
  assert.deepEqual(decideAutoMerge({ ...base, assessment: assessment({ risk: { confidence: 'low' } }) }), {
    eligible: false,
    reason: 'low_confidence',
  });
  assert.deepEqual(
    decideAutoMerge({
      ...base,
      assessment: assessment({ governance: { auto_approval: 'enabled', implementation_review: 'ai+human' } }),
    }),
    { eligible: false, reason: 'human_review_required' },
  );
  assert.deepEqual(decideAutoMerge({ ...base, autoMerge: false }), {
    eligible: false,
    reason: 'disabled_by_flag',
  });
});
