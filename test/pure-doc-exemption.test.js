import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { isPureDocChange } from '../src/assess/rules/builtin.js';
import { assess } from '../src/assess/index.js';
import { runLint } from '../src/commands/lint.js';
import { runVerify } from '../src/commands/verify.js';

function makeDocAssessment(overrides = {}) {
  return {
    risk: { level: 'L0' },
    vectors: {
      v1_intent: { level: 'L0', evidence: [{ id: 'V1_AI_DOC_EVALUATION' }] },
      v2_security: { level: 'L1', no_signal: true },
      v3_topology: { level: 'L1', no_signal: true },
    },
    ...overrides,
  };
}

test('isPureDocChange: approves genuine L0 pure-doc changes and fails closed on code/governance/non-L0', () => {
  assert.equal(isPureDocChange({ assessment: makeDocAssessment(), changedFiles: [] }), true);
  assert.equal(
    isPureDocChange({
      assessment: makeDocAssessment(),
      changedFiles: ['docs/design/README.md', 'docs/design/01-overview.md', 'openspec/changes/x/proposal.md'],
    }),
    true,
  );

  // Fail closed: any source code file disqualifies
  assert.equal(
    isPureDocChange({
      assessment: makeDocAssessment(),
      changedFiles: ['docs/design/README.md', 'src/index.js'],
    }),
    false,
  );

  // Fail closed: any governance file disqualifies (AGENTS.md, skills, workflows, harness.lock)
  for (const govFile of [
    'AGENTS.md',
    '.agents/skills/asdlc-spec-review/SKILL.md',
    '.agents/workflows/asdlc-apply.md',
    '.github/skills/asdlc-spec-review/SKILL.md',
    '.asdlc/harness.lock',
  ]) {
    assert.equal(
      isPureDocChange({
        assessment: makeDocAssessment(),
        changedFiles: ['docs/design/README.md', govFile],
      }),
      false,
      `expected false when touching ${govFile}`,
    );
  }

  // Fail closed: L1/L2 or missing V1_AI_DOC_EVALUATION or active v2/v3 signal
  assert.equal(isPureDocChange({ assessment: makeDocAssessment({ risk: { level: 'L1' } }) }), false);
  assert.equal(
    isPureDocChange({
      assessment: makeDocAssessment({
        vectors: {
          v1_intent: { level: 'L0', evidence: [{ id: 'V1_AI_TEST_EVALUATION' }] },
          v2_security: { level: 'L1', no_signal: true },
          v3_topology: { level: 'L1', no_signal: true },
        },
      }),
    }),
    false,
  );
  assert.equal(
    isPureDocChange({
      assessment: makeDocAssessment({
        vectors: {
          v1_intent: { level: 'L0', evidence: [{ id: 'V1_AI_DOC_EVALUATION' }] },
          v2_security: { level: 'L2', no_signal: false },
          v3_topology: { level: 'L1', no_signal: true },
        },
      }),
    }),
    false,
  );
});

test('runLint & runVerify: skip BDD/AC test mapping and TDD evidence for L0 pure-doc change', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-puredoc-'));
  try {
    const git = (args) => execFileSync('git', args, { cwd: tmp, stdio: 'ignore' });
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Tester']);
    fs.writeFileSync(path.join(tmp, 'README.md'), '# Repo\n');
    git(['add', '.']);
    git(['commit', '-m', 'init']);

    const cid = 'design-docs-only';
    const cdir = path.join(tmp, 'openspec', 'changes', cid);
    fs.mkdirSync(path.join(cdir, 'specs', 'design-docs'), { recursive: true });
    fs.writeFileSync(
      path.join(cdir, '.openspec.yaml'),
      'schema: agentic-repo-change\nlevel: "L0"\nworkflowMode: "single-pr"\nrequirement: "generate design docs under /docs"\n',
    );
    fs.writeFileSync(path.join(cdir, 'explore.md'), '# Explore\nNo code changes.\n');
    fs.writeFileSync(path.join(cdir, 'proposal.md'), '## Why\nAdd design documentation under docs/.\n');
    fs.writeFileSync(
      path.join(cdir, 'design.md'),
      '# Technical Design\n\n## Overview\nPure documentation structure under `docs/design/` covering product context, architecture, domain model, and operations without modifying any executable source code.\n',
    );
    fs.writeFileSync(path.join(cdir, 'clarifications.md'), '# Clarifications\n## Settled decisions\n- Docs only.\n');
    // Intentionally NO AC -> (test: ...) mapping and NO BDD scenario!
    fs.writeFileSync(path.join(cdir, 'specs', 'design-docs', 'spec.md'), '## Purpose\nDocument the system.\n');
    // Intentionally NO verify evidence line!
    fs.writeFileSync(path.join(cdir, 'tasks.md'), '- [x] 1.1 Write docs/design/README.md\n');

    fs.mkdirSync(path.join(tmp, 'docs', 'design'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'docs', 'design', 'README.md'), '# Design Docs\n');

    git(['checkout', '-b', `feat/${cid}`]);
    git(['add', '.']);
    git(['commit', '-m', 'docs: add design docs']);

    // Sanity check: assess classifies this as L0 doc evaluation
    const a = assess({
      stage: 'impl',
      changeId: cid,
      requirement: 'generate design docs under /docs',
      changedFiles: ['docs/design/README.md'],
      repoRoot: tmp,
      persist: false,
    });
    assert.equal(a.risk.level, 'L0');
    assert.equal(isPureDocChange({ assessment: a, changedFiles: ['docs/design/README.md'] }), true);

    // runLint should skip BDD + acceptance criteria and pass
    const lintCode = runLint(cid, { repoRoot: tmp, json: true, persist: false });
    assert.equal(lintCode, 0);

    // runVerify should skip tdd-evidence and BDD + acceptance criteria and pass
    runVerify(cid, { repoRoot: tmp, skipOpenspec: true, skipExternal: true, persist: false, json: true, ci: false });
    assert.equal(process.exitCode || 0, 0);
  } finally {
    process.exitCode = 0;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
