import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { newChange } from '../src/commands/new.js';
import { driveSpecAuthoring, settleClarifications, extractOpenQuestions, generateTasksYamlFromSpecs } from '../src/run/planner.js';
import { ensureTasksYamlForApply, classifyApplyRoute, runV2ApplyPipeline } from '../src/commands/apply.js';
import { resolveTrustedTestCommand } from '../src/run/testing.js';
import { runLint } from '../src/commands/lint.js';
import { parseTasksYaml, validateTasksDag } from '../src/run/tasks-schema.js';
import { parseJsonOutput } from '../src/run/harness.js';

function tmpRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-planner-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 't@x'], { cwd: repo });
  fs.mkdirSync(path.join(repo, 'openspec'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src', 'planner-demo'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'test', 'planner-demo'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'README.md'), '# test');
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo });
  return repo;
}

test('driveSpecAuthoring: applies bounded idle stall timeout to planning harness', async () => {
  const repo = tmpRepo();
  try {
    const slug = newChange('build planner demo module', {
      repoRoot: repo,
      openspec: false,
      id: 'plan-stall',
      standaloneDrive: true,
    });
    const slowAdapter = {
      id: 'mock-stall',
      command: process.execPath,
      useStdin: true,
      probeArgs: ['-e', 'console.log("fake-stall 1.0.0")'],
      buildArgs: () => ['-e', 'setTimeout(() => console.log(JSON.stringify({ ok: true })), 5000)'],
      parseOutput: parseJsonOutput,
    };
    await assert.rejects(
      () => driveSpecAuthoring({
        repoRoot: repo,
        slug,
        requirement: 'build planner demo module',
        opts: { adapterOverride: slowAdapter, planStallTimeoutMs: 400, planStallRetries: 0 },
      }),
      (err) => err?.code === 'HARNESS_STALLED',
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('driveSpecAuthoring: retries a stalled planning harness once with a fresh session', async () => {
  const repo = tmpRepo();
  try {
    const slug = newChange('build planner demo module', {
      repoRoot: repo,
      openspec: false,
      id: 'plan-stall-retry',
      standaloneDrive: true,
    });
    const SCRIPT = `
const fs = require('fs'); const path = require('path');
const cwd = process.cwd();
const marker = path.join(cwd, '.stall-once-marker');
const cdir = path.join(cwd, 'openspec', 'changes', 'plan-stall-retry');
if (!fs.existsSync(marker)) {
  fs.writeFileSync(marker, '1');
  setTimeout(() => console.log(JSON.stringify({ ok: true })), 5000);
} else {
  fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
  fs.writeFileSync(path.join(cdir, 'proposal.md'), '# Proposal\\n\\n## Impact\\n\\n\`\`\`yaml\\npaths:\\n  - src/planner-demo/**\\n  - test/planner-demo/**\\n\`\`\`\\n');
  fs.writeFileSync(path.join(cdir, 'specs', 'core', 'spec.md'), '## Purpose\\nImplements the planner demo capability end-to-end with full test coverage.\\n## ADDED Requirements\\n### Requirement: Demo capability\\nThe system SHALL demo.\\n#### Scenario: S\\n- **GIVEN** x\\n- **WHEN** y\\n- **THEN** z\\n- [ ] AC1: works (test: test/planner-demo/app.test.js)\\n## Test Strategy\\nUnit\\n');
  fs.writeFileSync(path.join(cdir, 'clarifications.md'), '# Clarifications\\n\\n## Open questions\\n<!-- none -->\\n');
  console.log(JSON.stringify({ ok: true, sessionId: 'retry-ok', result: 'recovered' }));
}
`;
    const retryAdapter = {
      id: 'mock-stall-retry',
      command: process.execPath,
      useStdin: true,
      probeArgs: ['-e', 'console.log("fake-stall-retry 1.0.0")'],
      buildArgs: () => ['-e', SCRIPT],
      parseOutput: parseJsonOutput,
    };
    const lintCode = await driveSpecAuthoring({
      repoRoot: repo,
      slug,
      requirement: 'build planner demo module',
      opts: {
        adapterOverride: retryAdapter,
        planStallTimeoutMs: 400,
        planStallRetries: 1,
        planStallRetryDelayMs: 10,
      },
    });
    assert.equal(lintCode, 0, 'retry after transient stall should converge and lint clean');
    assert.ok(fs.existsSync(path.join(repo, 'openspec', 'changes', slug, 'proposal.md')));
    assert.ok(
      fs.existsSync(path.join(repo, '.sdd', 'changes', slug, 'runs', 'plan', 'round-1.attempt-1.log')),
      'stalled attempt log should be preserved',
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// Node -e script that behaves like a planning harness across two invocations:
// round 1 raises an [OPEN] clarification; round 2 finalizes all spec artifacts.
const FAKE_SCRIPT = `
const fs = require('fs'); const path = require('path');
const cwd = process.cwd();
const roundFile = path.join(cwd, '.fake-plan-round');
const round = fs.existsSync(roundFile) ? (Number(fs.readFileSync(roundFile, 'utf8')) || 0) + 1 : 1;
fs.writeFileSync(roundFile, String(round));
const slug = 'plan-demo';
const cdir = path.join(cwd, 'openspec', 'changes', slug);
fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
fs.mkdirSync(path.join(cwd, '.sdd', 'changes', slug), { recursive: true });
if (round === 1) {
  fs.writeFileSync(path.join(cdir, 'clarifications.md'),
    '# Clarifications: ' + slug + '\\n\\n## Open questions\\n- [OPEN] Which storage backend should we use: Postgres or SQLite? (recommended: Postgres)\\n');
} else {
  fs.writeFileSync(path.join(cdir, 'proposal.md'),
    '# Proposal: ' + slug + '\\n\\n## Impact\\n\\n\`\`\`yaml\\npaths:\\n  - src/planner-demo/**\\n  - test/planner-demo/**\\n\`\`\`\\n');
  fs.writeFileSync(path.join(cdir, 'specs', 'core', 'spec.md'),
    '## Purpose\\nImplements the planner demo capability end-to-end with full test coverage.\\n## ADDED Requirements\\n### Requirement: Demo capability\\nThe system SHALL demo.\\n#### Scenario: S\\n- **GIVEN** x\\n- **WHEN** y\\n- **THEN** z\\n- [ ] AC1: works (test: test/planner-demo/app.test.js)\\n## Test Strategy\\nUnit\\n');
  fs.writeFileSync(path.join(cdir, 'clarifications.md'),
    '# Clarifications: ' + slug + '\\n\\n## Settled decisions\\n- Which storage backend should we use: Postgres or SQLite? -> Postgres\\n\\n## Open questions\\n<!-- none -->\\n');
  fs.writeFileSync(path.join(cdir, 'tasks.md'), '# Tasks: ' + slug + '\\n\\n- [ ] T1 [IMPL] demo\\n');
}
console.log(JSON.stringify({ sessionId: 'plan-' + round, result: 'ok', text: 'authored round ' + round }));
`;

function makePlanAdapter() {
  return {
    id: 'mock-plan',
    command: process.execPath,
    useStdin: true,
    probeArgs: ['-e', 'console.log("fake-plan 1.0.0")'],
    buildArgs: () => ['-e', FAKE_SCRIPT],
    parseOutput: parseJsonOutput,
  };
}

test('extractOpenQuestions / settleClarifications: moves [OPEN] forks into settled decisions', () => {
  const cdir = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-clar-'));
  try {
    fs.writeFileSync(path.join(cdir, 'clarifications.md'), [
      '# Clarifications: demo',
      '',
      '## Settled decisions',
      '- existing decision -> yes',
      '',
      '## Open questions',
      '- [OPEN] A or B? (recommended: A)',
      '- [OPEN] X or Y?',
    ].join('\n'));
    const open = extractOpenQuestions(fs.readFileSync(path.join(cdir, 'clarifications.md'), 'utf8'));
    assert.deepEqual(open, ['A or B? (recommended: A)', 'X or Y?']);

    const settledCount = settleClarifications(cdir, ['A', 'X']);
    assert.equal(settledCount, 2);
    const text = fs.readFileSync(path.join(cdir, 'clarifications.md'), 'utf8');
    assert.doesNotMatch(text, /\[OPEN\]/);
    assert.match(text, /A or B\? \(recommended: A\) -> A/);
    assert.match(text, /X or Y\? -> X/);
  } finally {
    fs.rmSync(cdir, { recursive: true, force: true });
  }
});

test('generateTasksYamlFromSpecs: deterministic DAG from spec ACs + Impact envelope that passes DAG validation', () => {
  const repo = tmpRepo();
  try {
    newChange('build planner demo module', { repoRoot: repo, openspec: false, id: 'plan-demo' });
    const cdir = path.join(repo, 'openspec', 'changes', 'plan-demo');
    fs.writeFileSync(path.join(cdir, 'proposal.md'), '# Proposal\n## Impact\n```yaml\npaths:\n  - src/planner-demo/**\n  - test/planner-demo/**\n```\n');
    fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
    fs.writeFileSync(path.join(cdir, 'specs', 'core', 'spec.md'), '## Purpose\nP\n## ADDED Requirements\n### Requirement: R1\nThe system SHALL do X.\n#### Scenario: S\n- **GIVEN** a\n- **WHEN** b\n- **THEN** c\n- [ ] AC1: works (test: test/planner-demo/app.test.js)\n- [ ] AC2: also works\n## Test Strategy\nUnit\n');

    const gen = generateTasksYamlFromSpecs(repo, 'plan-demo');
    assert.equal(gen.generated, true);
    assert.equal(gen.taskCount, 1);

    const parsed = parseTasksYaml(fs.readFileSync(path.join(repo, '.sdd', 'changes', 'plan-demo', 'tasks.yaml'), 'utf8'));
    assert.equal(parsed.ok, true);
    const dag = validateTasksDag(parsed.doc, {
      specAcs: [{ id: 'AC1' }, { id: 'AC2' }],
      impactPaths: ['src/planner-demo/**', 'test/planner-demo/**'],
    });
    assert.equal(dag.ok, true);
    assert.deepEqual(parsed.doc.tasks[0].ac, ['AC1', 'AC2']);
    assert.deepEqual(parsed.doc.tasks[0].scope, ['src/planner-demo/**', 'test/planner-demo/app.test.js']);

    // Idempotent: a second call does not overwrite
    const again = generateTasksYamlFromSpecs(repo, 'plan-demo');
    assert.equal(again.generated, false);
    assert.equal(again.reason, 'already_exists');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('generateTasksYamlFromSpecs narrows per-task scope and avoids synthetic dependency fan-in', () => {
  const repo = tmpRepo();
  try {
    newChange('build two-module demo', { repoRoot: repo, openspec: false, id: 'scope-demo' });
    const cdir = path.join(repo, 'openspec', 'changes', 'scope-demo');
    for (const dir of ['src/alpha', 'src/beta', 'test/alpha', 'test/beta']) {
      fs.mkdirSync(path.join(repo, dir), { recursive: true });
    }
    fs.writeFileSync(path.join(cdir, 'proposal.md'), '# Proposal\n## Impact\n```yaml\npaths:\n  - src/alpha/**\n  - test/alpha/**\n  - src/beta/**\n  - test/beta/**\n```\n');
    fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
    fs.writeFileSync(path.join(cdir, 'specs', 'core', 'spec.md'), [
      '## Purpose', 'Two-module scope inference fixture.', '## ADDED Requirements',
      '### Requirement: Alpha',
      'The system SHALL implement alpha.',
      '#### Scenario: A',
      '- **GIVEN** a', '- **WHEN** b', '- **THEN** c',
      '- [ ] AC1: alpha works (test: test/alpha/a.test.js)',
      '### Requirement: Beta',
      'The system SHALL implement beta.',
      '#### Scenario: B',
      '- **GIVEN** a', '- **WHEN** b', '- **THEN** c',
      '- [ ] AC2: beta works (test: test/beta/b.test.js)',
      '## Test Strategy', 'Unit',
    ].join('\n'));
    const gen = generateTasksYamlFromSpecs(repo, 'scope-demo');
    assert.equal(gen.generated, true);
    const parsed = parseTasksYaml(fs.readFileSync(path.join(repo, '.sdd', 'changes', 'scope-demo', 'tasks.yaml'), 'utf8'));
    assert.equal(parsed.ok, true);
    assert.equal(parsed.doc.tasks.length, 2);
    const [alpha, beta] = parsed.doc.tasks;
    assert.deepEqual(alpha.scope, ['src/alpha/**', 'test/alpha/a.test.js']);
    assert.deepEqual(beta.scope, ['src/beta/**', 'test/beta/b.test.js']);
    assert.deepEqual(alpha.dependsOn, []);
    assert.deepEqual(beta.dependsOn, []);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('driveSpecAuthoring: standalone CLI drives planning harness, collects answers, generates tasks.yaml, and lints clean', async () => {
  const repo = tmpRepo();
  try {
    const slug = newChange('build planner demo module', {
      repoRoot: repo,
      openspec: false,
      id: 'plan-demo',
      standaloneDrive: true,
    });
    const cdir = path.join(repo, 'openspec', 'changes', slug);

    const lintCode = await driveSpecAuthoring({
      repoRoot: repo,
      slug,
      requirement: 'build planner demo module',
      opts: { adapterOverride: makePlanAdapter(), answers: ['Postgres'] },
    });
    assert.equal(lintCode, 0, 'lint should pass after standalone spec authoring');

    const clar = fs.readFileSync(path.join(cdir, 'clarifications.md'), 'utf8');
    assert.doesNotMatch(clar, /\[OPEN\]/);
    assert.match(clar, /Postgres/);

    const proposal = fs.readFileSync(path.join(cdir, 'proposal.md'), 'utf8');
    assert.match(proposal, /## Impact/);

    // `new` focuses on Spec + Impact + native tasks.md; `.sdd/<slug>/tasks.yaml` is compiled at `apply` start.
    assert.equal(fs.existsSync(path.join(cdir, 'tasks.md')), true);
    const tasksYamlPath = path.join(repo, '.sdd', 'changes', slug, 'tasks.yaml');
    assert.equal(fs.existsSync(tasksYamlPath), false, 'tasks.yaml must not be generated during `new`');

    const prep = ensureTasksYamlForApply(repo, slug);
    assert.equal(prep.ready, true);
    assert.equal(prep.generated, true);
    assert.equal(fs.existsSync(tasksYamlPath), true);
    const parsed = parseTasksYaml(fs.readFileSync(tasksYamlPath, 'utf8'));
    assert.equal(parsed.ok, true);
    assert.equal(parsed.doc.tasks.length, 1);

    // Calling ensureTasksYamlForApply again is idempotent.
    const second = ensureTasksYamlForApply(repo, slug);
    assert.equal(second.ready, true);
    assert.equal(second.generated, false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('driveSpecAuthoring: multi-round clarifications consume the injected answer queue in order (history is not re-consumed)', async () => {
  const repo = tmpRepo();
  try {
    const slug = newChange('build planner demo module', {
      repoRoot: repo,
      openspec: false,
      id: 'plan-demo',
      standaloneDrive: true,
    });
    const cdir = path.join(repo, 'openspec', 'changes', slug);

    // Fake harness that raises a DIFFERENT question on rounds 1 and 2, records every
    // prompt it receives, and finalizes on round 3.
    const script = `
const fs = require('fs'); const path = require('path');
const cwd = process.cwd();
const prompt = fs.readFileSync(0, 'utf8');
const roundFile = path.join(cwd, '.fake-plan-round');
const round = fs.existsSync(roundFile) ? (Number(fs.readFileSync(roundFile, 'utf8')) || 0) + 1 : 1;
fs.writeFileSync(roundFile, String(round));
fs.appendFileSync(path.join(cwd, '.plan-prompts.jsonl'), JSON.stringify({ round, prompt }) + '\\n');
const slug = 'plan-demo';
const cdir = path.join(cwd, 'openspec', 'changes', slug);
fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
fs.mkdirSync(path.join(cwd, '.sdd', 'changes', slug), { recursive: true });
if (round === 1) {
  fs.writeFileSync(path.join(cdir, 'clarifications.md'), '# Clarifications\\n\\n## Open questions\\n- [OPEN] Storage backend? (recommended: Postgres)\\n');
} else if (round === 2) {
  fs.writeFileSync(path.join(cdir, 'clarifications.md'), '# Clarifications\\n\\n## Open questions\\n- [OPEN] Retry policy? (recommended: exponential)\\n');
} else {
  fs.writeFileSync(path.join(cdir, 'proposal.md'), '# Proposal\\n\\n## Impact\\n\\n\`\`\`yaml\\npaths:\\n  - src/planner-demo/**\\n  - test/planner-demo/**\\n\`\`\`\\n');
  fs.writeFileSync(path.join(cdir, 'specs', 'core', 'spec.md'), '## Purpose\\nImplements the planner demo capability end-to-end with full test coverage.\\n## ADDED Requirements\\n### Requirement: Demo capability\\nThe system SHALL demo.\\n#### Scenario: S\\n- **GIVEN** x\\n- **WHEN** y\\n- **THEN** z\\n- [ ] AC1: works (test: test/planner-demo/app.test.js)\\n## Test Strategy\\nUnit\\n');
  fs.writeFileSync(path.join(cdir, 'clarifications.md'), '# Clarifications\\n\\n## Settled decisions\\n- Storage backend? -> Postgres\\n- Retry policy? -> exponential\\n\\n## Open questions\\n<!-- none -->\\n');
  fs.writeFileSync(path.join(cdir, 'tasks.md'), '# Tasks\\n\\n- [ ] T1 [IMPL] demo\\n');
}
console.log(JSON.stringify({ sessionId: 'plan-' + round, result: 'ok', text: 'round ' + round }));
`;
    const adapter = {
      id: 'mock-plan-multi',
      command: process.execPath,
      useStdin: true,
      probeArgs: ['-e', 'console.log("fake-plan 2.0.0")'],
      buildArgs: () => ['-e', script],
      parseOutput: parseJsonOutput,
    };

    const lintCode = await driveSpecAuthoring({
      repoRoot: repo,
      slug,
      requirement: 'build planner demo module',
      opts: { adapterOverride: adapter, answers: ['Postgres', 'exponential'] },
    });
    assert.equal(lintCode, 0);

    const prompts = fs.readFileSync(path.join(repo, '.plan-prompts.jsonl'), 'utf8')
      .trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(prompts.length, 3);

    // Round 2 sees the round-1 decision as history.
    assert.match(prompts[1].prompt, /Storage backend\? \(recommended: Postgres\) -> Postgres/);
    assert.doesNotMatch(prompts[1].prompt, /Retry policy\?/);

    // Round 3 sees BOTH decisions, each paired with its own answer (not re-consumed).
    assert.match(prompts[2].prompt, /Storage backend\? \(recommended: Postgres\) -> Postgres/);
    assert.match(prompts[2].prompt, /Retry policy\? \(recommended: exponential\) -> exponential/);
    assert.doesNotMatch(prompts[2].prompt, /exponential -> Postgres|Postgres -> exponential/);

    const clar = fs.readFileSync(path.join(cdir, 'clarifications.md'), 'utf8');
    assert.doesNotMatch(clar, /\[OPEN\]/);
    assert.match(clar, /Storage backend\? -> Postgres/);
    assert.match(clar, /Retry policy\? -> exponential/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('driveSpecAuthoring: non-interactive without answers leaves open questions and does not fail the process', async () => {
  const repo = tmpRepo();
  try {
    const slug = newChange('build planner demo module', {
      repoRoot: repo,
      openspec: false,
      id: 'plan-demo',
      standaloneDrive: true,
    });
    // No answers, no TTY: round 1 raises a question, round 2 still finalizes (loop runs again)
    const lintCode = await driveSpecAuthoring({
      repoRoot: repo,
      slug,
      requirement: 'build planner demo module',
      opts: { adapterOverride: makePlanAdapter() },
    });
    assert.equal(lintCode, 0);
    const clar = fs.readFileSync(path.join(repo, 'openspec', 'changes', slug, 'clarifications.md'), 'utf8');
    assert.doesNotMatch(clar, /\[OPEN\]/); // round 2 settled it
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('ensureTasksYamlForApply: legacy V1 change without ## Impact falls back cleanly; malformed ## Impact throws TASKS_YAML_INVALID', () => {
  const repo = tmpRepo();
  try {
    // 1. Legacy V1 change (ACs present, no ## Impact YAML block)
    const legacyDir = path.join(repo, 'openspec', 'changes', 'legacy-v1');
    fs.mkdirSync(path.join(legacyDir, 'specs', 'core'), { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'proposal.md'), '# Proposal\n\n## Why\nLegacy change.\n');
    fs.writeFileSync(path.join(legacyDir, 'specs', 'core', 'spec.md'), '## Purpose\nLegacy.\n## ADDED Requirements\n### Requirement: Legacy\nThe system SHALL work.\n#### Scenario: S\n- **GIVEN** a\n- **WHEN** b\n- **THEN** c\n- [ ] AC1: works (test: test/legacy.test.js)\n');
    const legacyRes = ensureTasksYamlForApply(repo, 'legacy-v1');
    assert.equal(legacyRes.ready, false);
    assert.equal(legacyRes.reason, 'no_impact_paths');

    // 2. V2 change with ## Impact present but empty/malformed -> must fail loudly, never silent V1 fallback
    const badDir = path.join(repo, 'openspec', 'changes', 'bad-impact');
    fs.mkdirSync(path.join(badDir, 'specs', 'core'), { recursive: true });
    fs.writeFileSync(path.join(badDir, 'proposal.md'), '# Proposal\n\n## Impact\n\n```yaml\npaths: []\n```\n');
    fs.writeFileSync(path.join(badDir, 'specs', 'core', 'spec.md'), '## Purpose\nBad impact.\n## ADDED Requirements\n### Requirement: Bad\nThe system SHALL work.\n#### Scenario: S\n- **GIVEN** a\n- **WHEN** b\n- **THEN** c\n- [ ] AC1: works (test: test/bad.test.js)\n');
    assert.throws(
      () => ensureTasksYamlForApply(repo, 'bad-impact'),
      (err) => err?.code === 'TASKS_YAML_INVALID'
    );

    // 3. ## Impact heading present WITHOUT fenced yaml block:
    //    falls back in default V1 mode, but fails loudly when V2 is explicitly required
    const noFenceDir = path.join(repo, 'openspec', 'changes', 'no-fence-impact');
    fs.mkdirSync(path.join(noFenceDir, 'specs', 'core'), { recursive: true });
    fs.writeFileSync(path.join(noFenceDir, 'proposal.md'), '# Proposal\n\n## Impact\n\n- src/core/app.js\n');
    fs.writeFileSync(path.join(noFenceDir, 'specs', 'core', 'spec.md'), '## Purpose\nNo fence.\n## ADDED Requirements\n### Requirement: NoFence\nThe system SHALL work.\n#### Scenario: S\n- **GIVEN** a\n- **WHEN** b\n- **THEN** c\n- [ ] AC1: works (test: test/bad.test.js)\n');
    const noFenceV1 = ensureTasksYamlForApply(repo, 'no-fence-impact');
    assert.equal(noFenceV1.ready, false);
    assert.throws(
      () => ensureTasksYamlForApply(repo, 'no-fence-impact', { requireV2: true }),
      (err) => err?.code === 'TASKS_YAML_INVALID'
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('runLint: validates ## Impact envelope at spec stage even when tasks.yaml does not exist yet', () => {
  const repo = tmpRepo();
  try {
    const captureLintJson = (s) => {
      let out = '';
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = (chunk, ...rest) => {
        out += String(chunk);
        return true;
      };
      try {
        const code = runLint(s, { repoRoot: repo, json: true });
        return { code, payload: JSON.parse(out) };
      } finally {
        process.stdout.write = origWrite;
      }
    };

    const slug = newChange('validate impact envelope early', {
      repoRoot: repo,
      openspec: false,
      id: 'impact-lint',
      standaloneDrive: true,
    });
    const cdir = path.join(repo, 'openspec', 'changes', slug);
    fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
    fs.writeFileSync(path.join(cdir, 'clarifications.md'), '# Clarifications\n\n## Settled decisions\n- ok\n\n## Open questions\n<!-- none -->\n');
    fs.writeFileSync(path.join(cdir, 'proposal.md'), '# Proposal\n\n## Impact\n\n```yaml\npaths:\n  - src/**\n```\n');
    fs.writeFileSync(path.join(cdir, 'specs', 'core', 'spec.md'), '## Purpose\nValidates impact envelope even before tasks.yaml exists.\n## ADDED Requirements\n### Requirement: Impact\nThe system SHALL validate impact.\n#### Scenario: S\n- **GIVEN** a\n- **WHEN** b\n- **THEN** c\n- [ ] AC1: works (test: test/impact/app.test.js)\n## Test Strategy\nUnit\n');
    fs.writeFileSync(path.join(cdir, 'tasks.md'), '# Tasks\n\n- [ ] T1 [IMPL] work\n');

    // Broad glob `src/**` must fail the specific Impact envelope check before apply
    const broad = captureLintJson(slug);
    assert.equal(broad.code, 1, 'broad glob src/** in ## Impact must fail lint before apply');
    const envRow = broad.payload.results.find((r) => r.name === 'Impact envelope');
    assert.ok(envRow && envRow.status === 'fail', 'Impact envelope check must fail');
    assert.match(envRow.detail, /src\/\*\*/);

    // Sibling case: ## Impact heading present WITHOUT a fenced yaml block surfaces a warning on Impact envelope (V1 compat)
    fs.writeFileSync(path.join(cdir, 'proposal.md'), '# Proposal\n\n## Impact\n\n- src/impact/app.js\n');
    const noFence = captureLintJson(slug);
    assert.equal(noFence.code, 0, 'V1 ## Impact without yaml fence remains backward-compatible');
    const noFenceRow = noFence.payload.results.find((r) => r.name === 'Impact envelope');
    assert.ok(noFenceRow && noFenceRow.status === 'warn', 'Impact envelope check must warn when yaml fence is missing');
    assert.match(noFenceRow.detail, /yaml/i);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('runLint warns when tasks.yaml exceeds the task count soft limit without failing', () => {
  const repo = tmpRepo();
  try {
    const captureLintJson = (s) => {
      let out = '';
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = (chunk) => { out += String(chunk); return true; };
      try {
        const code = runLint(s, { repoRoot: repo, json: true });
        return { code, payload: JSON.parse(out) };
      } finally {
        process.stdout.write = origWrite;
      }
    };

    const slug = newChange('many tasks warning', {
      repoRoot: repo,
      openspec: false,
      id: 'task-warn',
      standaloneDrive: true,
    });
    const cdir = path.join(repo, 'openspec', 'changes', slug);
    fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
    fs.writeFileSync(path.join(cdir, 'clarifications.md'), '# Clarifications\n\n## Settled decisions\n- ok\n\n## Open questions\n<!-- none -->\n');
    fs.writeFileSync(path.join(cdir, 'proposal.md'), '# Proposal\n\n## Impact\n\n```yaml\npaths:\n  - src/planner-demo/**\n  - test/planner-demo/**\n```\n');
    const requirements = Array.from({ length: 16 }, (_, i) => `### Requirement: R${i + 1}\nThe system SHALL handle capability ${i + 1}.\n#### Scenario: S${i + 1}\n- **GIVEN** a\n- **WHEN** b\n- **THEN** c\n- [ ] AC${i + 1}: works (test: test/planner-demo/app.test.js)`).join('\n');
    fs.writeFileSync(path.join(cdir, 'specs', 'core', 'spec.md'), `## Purpose\nValidates task-count warning for many tasks in a single change.\n## ADDED Requirements\n${requirements}\n## Test Strategy\nUnit\n`);

    const sddDir = path.join(repo, '.sdd', 'changes', slug);
    fs.mkdirSync(sddDir, { recursive: true });
    const taskLines = Array.from({ length: 16 }, (_, i) => `  - id: T${i + 1}\n    title: Task ${i + 1}\n    ac: [AC${i + 1}]\n    scope: [src/planner-demo/**]`).join('\n');
    fs.writeFileSync(path.join(sddDir, 'tasks.yaml'), `version: 1\ntasks:\n${taskLines}\n`);

    const res = captureLintJson(slug);
    assert.equal(res.code, 0, `task count warning must not fail lint: ${JSON.stringify(res.payload.results.filter((r) => r.status === 'fail'))}`);
    const warnRow = res.payload.results.find((r) => r.name === 'task count');
    assert.ok(warnRow && warnRow.status === 'warn', 'expected task count warning');
    assert.match(warnRow.detail, /16 task\(s\)/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('classifyApplyRoute: routes V1 vs V2 cleanly across Impact and explicitV2 combinations', () => {
  assert.equal(classifyApplyRoute({ proposalText: '## Why\nLegacy', hasTasksYaml: false, explicitV2: false }).route, 'guard');
  assert.equal(classifyApplyRoute({ proposalText: '## Impact\n- src/a.js', hasTasksYaml: false, explicitV2: false }).route, 'guard');
  assert.equal(classifyApplyRoute({ proposalText: '## Impact\n- src/a.js', hasTasksYaml: false, explicitV2: true }).route, 'dag');
  assert.equal(classifyApplyRoute({ proposalText: '## Impact\n```yaml\npaths:\n  - src/a/**\n```', hasTasksYaml: false, explicitV2: false }).route, 'dag');
  assert.equal(classifyApplyRoute({ proposalText: '## Why\nLegacy', hasTasksYaml: true, explicitV2: false }).route, 'dag');
});

test('runV2ApplyPipeline: compiles tasks.yaml, completes DAG, and runs independent review loop without ReferenceError', async () => {
  const repo = tmpRepo();
  try {
    const slug = 'e2e-apply-rev';
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }));
    fs.writeFileSync(path.join(repo, 'openspec', 'config.yaml'), 'schema: agentic-repo-change\ntest:\n  runner: "node --test"\n');
    fs.writeFileSync(path.join(repo, 'src', 'planner-demo', 'app.js'), 'export function ok() { return false; }\n');
    fs.writeFileSync(path.join(repo, 'test', 'planner-demo', 'base.test.js'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('base', () => assert.equal(1, 1));\n");
    const cdir = path.join(repo, 'openspec', 'changes', slug);
    fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
    fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'schema: agentic-repo-change\nlevel: L1\nstatus: ready_for_impl\n');
    fs.writeFileSync(path.join(cdir, 'proposal.md'), '# Proposal\n\n## Impact\n\n```yaml\npaths:\n  - src/planner-demo/**\n  - test/planner-demo/**\n```\n');
    fs.writeFileSync(path.join(cdir, 'specs', 'core', 'spec.md'), '## Purpose\nE2E apply review test.\n## ADDED Requirements\n### Requirement: App\nThe system SHALL work.\n#### Scenario: S\n- **GIVEN** a\n- **WHEN** b\n- **THEN** c\n- [ ] AC1: works (test: test/planner-demo/app.test.js)\n## Test Strategy\nUnit\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'seed change'], { cwd: repo });

    const prep = ensureTasksYamlForApply(repo, slug);
    assert.equal(prep.ready, true);
    assert.equal(prep.generated, true);

    const execScript = `
const fs = require('fs'); const path = require('path'); const { execFileSync } = require('child_process');
const cwd = process.cwd();
const prompt = fs.readFileSync(0, 'utf8');
if (prompt.includes('independent code reviewer') || prompt.includes('verdict')) {
  console.log(JSON.stringify({ sessionId: 'rev-1', verdict: 'APPROVE', result: 'ok', text: 'verdict: APPROVE' }));
  process.exit(0);
}
fs.mkdirSync(path.join(cwd, 'src', 'planner-demo'), { recursive: true });
fs.mkdirSync(path.join(cwd, 'test', 'planner-demo'), { recursive: true });
fs.writeFileSync(path.join(cwd, 'test', 'planner-demo', 'app.test.js'), "import test from 'node:test';\\nimport assert from 'node:assert/strict';\\nimport { ok } from '../../src/planner-demo/app.js';\\ntest('ac1', () => assert.equal(ok(), true));\\n");
execFileSync('git', ['add', '-A'], { cwd });
execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'test(T1): red'], { cwd });
fs.writeFileSync(path.join(cwd, 'src', 'planner-demo', 'app.js'), 'export function ok() { return true; }\\n');
execFileSync('git', ['add', '-A'], { cwd });
execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'feat(T1): green'], { cwd });
console.log(JSON.stringify({ sessionId: 'impl-1', result: 'ok', text: 'done' }));
`;
    const adapter = {
      id: 'mock-apply-e2e',
      command: process.execPath,
      useStdin: true,
      probeArgs: ['-e', 'console.log("fake-apply 2.0.0")'],
      buildArgs: () => ['-e', execScript],
      parseOutput: parseJsonOutput,
    };

    const out = await runV2ApplyPipeline({
      changeId: slug,
      repoRoot: repo,
      slug,
      tasksYamlPath: prep.path,
      opts: { protectedBranch: 'origin/main', runnerMode: 'goal', json: true },
      adapterOverride: adapter,
    });
    assert.equal(out.exitCode, 0);
    assert.equal(out.res.status, 'completed');
    assert.equal(out.reviewLoopResult?.review?.verdict, 'APPROVE');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('newChange: resumes incomplete or --resume draft changes, and blocks approved changes', () => {
  const repo = tmpRepo();
  try {
    const slug = newChange('draft resume feature', {
      repoRoot: repo,
      openspec: false,
      id: 'resume-demo',
      standaloneDrive: true,
    });
    const cdir = path.join(repo, 'openspec', 'changes', slug);
    // Mark a settled decision in clarifications.md while proposal.md is still missing
    fs.writeFileSync(path.join(cdir, 'clarifications.md'), '# Clarifications\n\n## Settled decisions\n- Keep DB\n\n## Open questions\n- [OPEN] Use cache?\n');

    // Re-running newChange without --resume on an incomplete draft auto-resumes and preserves clarifications.md
    const resumedSlug = newChange('draft resume feature', {
      repoRoot: repo,
      openspec: false,
      id: 'resume-demo',
      standaloneDrive: true,
    });
    assert.equal(resumedSlug, slug);
    assert.match(fs.readFileSync(path.join(cdir, 'clarifications.md'), 'utf8'), /Keep DB/);

    // Complete the draft (proposal + specs, no [OPEN] questions)
    fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
    fs.writeFileSync(path.join(cdir, 'proposal.md'), '# Proposal\n');
    fs.writeFileSync(path.join(cdir, 'specs', 'core', 'spec.md'), '## Purpose\nComplete.\n');
    fs.writeFileSync(path.join(cdir, 'clarifications.md'), '# Clarifications\n\n## Open questions\n<!-- none -->\n');

    // Completed draft without --resume fails with --resume hint; with --resume succeeds
    assert.throws(
      () => newChange('draft resume feature', { repoRoot: repo, openspec: false, id: 'resume-demo' }),
      (err) => /already exists/.test(err?.message) && /--resume/.test(err?.hint)
    );
    assert.equal(newChange('draft resume feature', { repoRoot: repo, openspec: false, id: 'resume-demo', resume: true }), slug);

    // Approved change blocks even with --resume
    fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'schema: agentic-repo-change\nstatus: ready_for_impl\nspecSha: abc1234\n');
    assert.throws(
      () => newChange('draft resume feature', { repoRoot: repo, openspec: false, id: 'resume-demo', resume: true }),
      (err) => err?.code === 'CHANGE_ALREADY_APPROVED'
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('resolveTrustedTestCommand: greenfield fallback uses allowlisted worktree test runner when baseRef has none', () => {
  const repo = tmpRepo();
  try {
    // baseRef (main) has no openspec/config.yaml test.runner and no package.json
    assert.throws(
      () => resolveTrustedTestCommand(repo, { baseRef: 'main' }),
      (err) => err?.code === 'TRUSTED_TEST_CMD_MISSING'
    );
    const wt = path.join(repo, '.tmp-wt');
    fs.mkdirSync(path.join(wt, 'test'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'test', 'sample.test.mjs'), '');
    const resolved = resolveTrustedTestCommand(repo, { baseRef: 'main', worktreePath: wt });
    assert.equal(resolved.command, 'node --test');
    assert.equal(resolved.source, 'greenfield:allowlisted');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('revertNewOutsideChangeDir removes .gitkeep cheat files and prunes empty dirs while keeping spec changes', async () => {
  const { revertNewOutsideChangeDir } = await import('../src/run/planner.js');
  const repo = tmpRepo();
  try {
    const specFile = path.join(repo, 'openspec', 'changes', 'mvp-1', 'proposal.md');
    fs.mkdirSync(path.dirname(specFile), { recursive: true });
    fs.writeFileSync(specFile, '# spec\n', 'utf8');

    const gitkeep = path.join(repo, 'apps', 'server', '.gitkeep');
    fs.mkdirSync(path.dirname(gitkeep), { recursive: true });
    fs.writeFileSync(gitkeep, '', 'utf8');

    const reverted = revertNewOutsideChangeDir(repo, 'mvp-1', new Set());
    assert.deepEqual(reverted, ['apps/server/.gitkeep']);
    assert.equal(fs.existsSync(gitkeep), false);
    assert.equal(fs.existsSync(path.join(repo, 'apps')), false);
    assert.equal(fs.existsSync(specFile), true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
