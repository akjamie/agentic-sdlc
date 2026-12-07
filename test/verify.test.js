import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runVerify, checkSpecSymbols, checkScopeCreep, checkTestFidelity } from '../src/commands/verify.js';
import { installSchema } from '../src/lib/schema.js';

installSchema();

function tmpRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-verify-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'README.md'), '# test');
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'init'], { cwd: repo });
  return repo;
}

function scaffold(repo, changeId) {
  const slug = changeId.toLowerCase();
  const dir = path.join(repo, 'openspec', 'changes', slug);
  fs.mkdirSync(path.join(dir, 'specs', 'demo-cap'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'proposal.md'), '# Proposal\n\n## Why\nDemo change.\n');
  fs.writeFileSync(path.join(dir, 'explore.md'), '# Explore\n\n> generatedAt: 2026-01-01T00:00:00Z\n');
  fs.writeFileSync(path.join(dir, 'tasks.md'), '# Tasks\n\n- [x] 1.1 implement (AC1) verify: tests/demo.test.js\n');
  fs.writeFileSync(path.join(dir, 'specs', 'demo-cap', 'spec.md'),
    `# Spec Delta\n\n## Purpose\nA demo capability that exercises the BDD and AC quality harness.\n\n## ADDED Requirements\n\n### Requirement: Demo behavior\nThe system SHALL return a greeting.\n\n#### Scenario: Greeting\n- **GIVEN** a caller\n- **WHEN** it requests the greeting\n- **THEN** it receives "hello"\n\n**Acceptance criteria**\n- [ ] AC1: returns "hello" (test: tests/demo.test.js)\n\n## Constraints & NFRs\n\n## Out of Scope\n\n## Test Strategy\nUnit test asserts the greeting.\n`);
  return dir;
}

test('runVerify: fails with test-presence when source code is added without tests', () => {
  const repo = tmpRepo();
  const dir = scaffold(repo, 'TECH-1');
  fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'tests', 'demo.test.js'), '// test\n');

  // Spec commit on main
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'spec'], { cwd: repo });
  const specSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

  // Mark ready_for_impl in .openspec.yaml
  fs.writeFileSync(path.join(dir, '.openspec.yaml'), `schema: agentic-repo-change\nspecSha: "${specSha}"\nstatus: ready_for_impl\n`);
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'ready'], { cwd: repo });

  // Branch for impl
  execFileSync('git', ['checkout', '-qb', 'feat/tech-1'], { cwd: repo });

  // Developer touches source code in src/ but NO tests
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'greet.js'), 'export function greet() { return "hello"; }\n');
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'code-without-tests'], { cwd: repo });

  const exitCode = runVerify('TECH-1', {
    repoRoot: repo,
    protectedBranch: 'main',
    skipOpenspec: true,
    skipExternal: true,
  });

  assert.equal(exitCode, 1, 'verify must fail when source code is modified without test files');
});

test('runVerify: passes test-presence when source code is accompanied by test files', () => {
  const repo = tmpRepo();
  const dir = scaffold(repo, 'TECH-1');
  fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'tests', 'demo.test.js'), '// test\n');

  // Spec commit on main
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'spec'], { cwd: repo });
  const specSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

  // Mark ready_for_impl in .openspec.yaml
  fs.writeFileSync(path.join(dir, '.openspec.yaml'), `schema: agentic-repo-change\nspecSha: "${specSha}"\nstatus: ready_for_impl\n`);
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'ready'], { cwd: repo });

  // Branch for impl
  execFileSync('git', ['checkout', '-qb', 'feat/tech-1'], { cwd: repo });

  // Developer touches both source code and test files
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'greet.js'), 'export function greet() { return "hello"; }\n');
  fs.writeFileSync(path.join(repo, 'tests', 'demo.test.js'), '// updated test\n');
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'code-and-tests'], { cwd: repo });

  const exitCode = runVerify('TECH-1', {
    repoRoot: repo,
    protectedBranch: 'main',
    skipOpenspec: true,
    skipExternal: true,
    ci: false,
  });

  assert.equal(exitCode, 0, 'verify should pass when tests accompany code changes');
});

test('runVerify: fails with spec-tamper when implementation PR modifies locked spec files', () => {
  const repo = tmpRepo();
  const dir = scaffold(repo, 'TECH-1');
  fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'tests', 'demo.test.js'), '// test\n');

  // Spec commit on main
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'spec'], { cwd: repo });
  const specSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

  // Mark ready_for_impl in .openspec.yaml
  fs.writeFileSync(path.join(dir, '.openspec.yaml'), `schema: agentic-repo-change\nspecSha: "${specSha}"\nstatus: ready_for_impl\n`);
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'ready'], { cwd: repo });

  // Branch for impl
  execFileSync('git', ['checkout', '-qb', 'feat/tech-1'], { cwd: repo });

  // Developer implements code AND tests, but also sneaks in an edit to proposal.md
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'greet.js'), 'export function greet() { return "hello"; }\n');
  fs.writeFileSync(path.join(repo, 'tests', 'demo.test.js'), '// updated test\n');
  fs.writeFileSync(path.join(dir, 'proposal.md'), '# Proposal\n\n## Why\nSneaky unauthorized change!\n');
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'impl-with-tampered-spec'], { cwd: repo });

  const exitCode = runVerify('TECH-1', {
    repoRoot: repo,
    protectedBranch: 'main',
    skipOpenspec: true,
    skipExternal: true,
  });

  assert.equal(exitCode, 1, 'verify must reject implementation PR that modifies locked spec paths');
});

test('checkSpecSymbols: flags missing cited files and zero-prod-change specs, ignores Out of Scope and *_test.go', () => {
  const repo = tmpRepo();
  const dir = scaffold(repo, 'SYM-1');
  fs.writeFileSync(path.join(dir, 'specs', 'demo-cap', 'spec.md'),
    '# Spec\n\n## ADDED Requirements\n### Requirement: R1\nModify `api/chat_routes.py` and test `pkg/foo_test.go`.\n\n## Out of Scope\n- Future `services/v2_adapter.py`\n');

  const missingRes = checkSpecSymbols(repo, dir, ['demo-cap/spec.md'], ['tests/test_a.py']);
  assert.equal(missingRes.ok, false);
  assert.match(missingRes.detail, /missing file: api\/chat_routes\.py/);
  assert.doesNotMatch(missingRes.detail, /v2_adapter\.py/);
  assert.doesNotMatch(missingRes.detail, /foo_test\.go/);

  fs.mkdirSync(path.join(repo, 'api'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'api', 'chat_routes.py'), 'def route(): pass\n');

  const zeroProdRes = checkSpecSymbols(repo, dir, ['demo-cap/spec.md'], ['pkg/foo_test.go']);
  assert.equal(zeroProdRes.ok, false);
  assert.match(zeroProdRes.detail, /0 non-test source files were modified/);

  const okRes = checkSpecSymbols(repo, dir, ['demo-cap/spec.md'], ['api/chat_routes.py', 'pkg/foo_test.go']);
  assert.equal(okRes.ok, true);
});

test('checkScopeCreep: enforces path specificity, Track A tasks.md isolation, and spec.md declarations', () => {
  const repo = tmpRepo();
  const dir = scaffold(repo, 'SCOPE-1');

  const failRes = checkScopeCreep(dir, 'scope-1', ['src/app.js', 'config/app.yaml', '.sdlc/policy.yaml']);
  assert.equal(failRes.ok, false);
  assert.match(failRes.detail, /config\/app\.yaml/);
  assert.match(failRes.detail, /\.sdlc\/policy\.yaml/);

  // .env.example declared in proposal must NOT authorize .env
  fs.writeFileSync(path.join(dir, 'proposal.md'), '# Proposal\nUpdate `.env.example` and `.agents/skills/asdlc-new/SKILL.md`.\n');
  const envFail = checkScopeCreep(dir, 'scope-1', ['.env']);
  assert.equal(envFail.ok, false);

  // One SKILL.md must NOT authorize a different skill's SKILL.md
  const skillFail = checkScopeCreep(dir, 'scope-1', ['.agents/skills/asdlc-apply/SKILL.md']);
  assert.equal(skillFail.ok, false);

  // Track A (!isSinglePr): declaring config/app.yaml in mutable tasks.md must NOT authorize it
  fs.writeFileSync(path.join(dir, 'tasks.md'), '# Tasks\n- [x] edit `config/app.yaml`\n');
  const trackAFail = checkScopeCreep(dir, 'scope-1', ['config/app.yaml'], { isSinglePr: false, specFiles: ['demo-cap/spec.md'] });
  assert.equal(trackAFail.ok, false);

  // Track B (isSinglePr): tasks.md declaration is accepted
  const trackBOk = checkScopeCreep(dir, 'scope-1', ['config/app.yaml'], { isSinglePr: true, specFiles: ['demo-cap/spec.md'] });
  assert.equal(trackBOk.ok, true);

  // Track A: declaring config/app.yaml in active spec.md authorizes it
  fs.writeFileSync(path.join(dir, 'specs', 'demo-cap', 'spec.md'), '# Spec\n\n## ADDED Requirements\nUpdate `config/app.yaml`.\n');
  const specOk = checkScopeCreep(dir, 'scope-1', ['config/app.yaml'], { isSinglePr: false, specFiles: ['demo-cap/spec.md'] });
  assert.equal(specOk.ok, true);
});

test('checkTestFidelity: catches uncommitted vacuous tests, node:assert/strict, 0-import mocks, and allows ESM dynamic import', () => {
  const vacuousNode = [
    "import assert from 'node:assert/strict';",
    "import { mock } from 'vitest';",
    'const fn = mock.fn(() => 42);',
    'assert.equal(fn(), 42);',
  ].join('\n');

  const nodeFail = checkTestFidelity(process.cwd(), 'main', 'HEAD', ['test/vac.test.js'], {
    nameStatusText: 'A\ttest/vac.test.js\n',
    addedTestContents: { 'test/vac.test.js': vacuousNode },
  });
  assert.equal(nodeFail.ok, false);

  const zeroImportGlobal = 'const fn = jest.fn(() => 1);\nexpect(fn()).toBe(1);\n';
  const zeroFail = checkTestFidelity(process.cwd(), 'main', 'HEAD', ['test/global.test.js'], {
    nameStatusText: 'A\ttest/global.test.js\n',
    addedTestContents: { 'test/global.test.js': zeroImportGlobal },
  });
  assert.equal(zeroFail.ok, false);

  const esmDynamic = [
    "import { vi, test, expect } from 'vitest';",
    'vi.fn();',
    "test('dynamic', async () => {",
    "  const mod = await import('../src/real.js');",
    '  expect(mod).toBeDefined();',
    '});',
  ].join('\n');
  const esmOk = checkTestFidelity(process.cwd(), 'main', 'HEAD', ['test/esm.test.js'], {
    nameStatusText: 'A\ttest/esm.test.js\n',
    addedTestContents: { 'test/esm.test.js': esmDynamic },
  });
  assert.equal(esmOk.ok, true);

  // Real untracked working-tree vacuous test in tmpRepo() must be caught by local checkTestFidelity
  const repo = tmpRepo();
  fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'tests', 'test_untracked.py'), 'from unittest.mock import Mock\ndef test_x():\n    m = Mock()\n    assert m\n');
  const untrackedFail = checkTestFidelity(repo, 'main', 'HEAD', ['tests/test_untracked.py']);
  assert.equal(untrackedFail.ok, false);
  assert.match(untrackedFail.detail, /tests\/test_untracked\.py/);
});
