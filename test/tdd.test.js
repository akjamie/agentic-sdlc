import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTestFile, isSourceFile, checkTestPresence, checkTaskEvidence, parseTaskItems } from '../src/lib/tdd.js';
import { runVerify } from '../src/commands/verify.js';
import { statusChange } from '../src/commands/status.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

test('isTestFile: recognizes standard test directories and file patterns', () => {
  assert.equal(isTestFile('test/foo.test.js'), true);
  assert.equal(isTestFile('tests/unit/bar.spec.ts'), true);
  assert.equal(isTestFile('src/__tests__/baz.js'), true);
  assert.equal(isTestFile('lib/feature.test.py'), true);
  // Polyglot patterns (Go, Python, Java)
  assert.equal(isTestFile('internal/auth/login_test.go'), true);
  assert.equal(isTestFile('app/test_handler.py'), true);
  assert.equal(isTestFile('src/test/UserAuthTest.java'), true);
  assert.equal(isTestFile('src/index.js'), false);
  assert.equal(isTestFile('README.md'), false);
});

test('isSourceFile: recognizes source code while ignoring tests, config, and docs', () => {
  assert.equal(isSourceFile('src/commands/verify.js'), true);
  assert.equal(isSourceFile('lib/util.ts'), true);
  assert.equal(isSourceFile('app/main.py'), true);
  assert.equal(isSourceFile('test/verify.test.js'), false);
  assert.equal(isSourceFile('docs/guide.md'), false);
  assert.equal(isSourceFile('openspec/changes/tech-1/tasks.md'), false);
  assert.equal(isSourceFile('.sdlc/policy.yaml'), false);
  assert.equal(isSourceFile('package.json'), false);
});

test('checkTestPresence: fails when source files modified with zero test files', () => {
  const diff = ['src/commands/verify.js', 'src/lib/tdd.js'];
  const res = checkTestPresence(diff);
  assert.equal(res.ok, false);
  assert.match(res.detail, /without corresponding test files/);
});

test('checkTestPresence: passes when test files accompany source files', () => {
  const diff = ['src/commands/verify.js', 'test/verify.test.js'];
  const res = checkTestPresence(diff);
  assert.equal(res.ok, true);
  assert.equal(res.sources.length, 1);
  assert.equal(res.tests.length, 1);
});

test('checkTestPresence: passes when only non-source files are touched', () => {
  const diff = ['README.md', 'openspec/changes/tech-1/proposal.md'];
  const res = checkTestPresence(diff);
  assert.equal(res.ok, true);
  assert.equal(res.sources.length, 0);
});

test('checkTaskEvidence: validates completion and verification annotations', () => {
  const valid = `
# Tasks
- [x] 1.1 implement greet (AC1) verify: test/greet.test.js
- [x] 1.2 [TEST] write failing test for logout
- [x] 1.3 [IMPL] implement logout
`;
  assert.equal(checkTaskEvidence(valid).ok, true);

  const missingVerify = `
# Tasks
- [x] 1.1 just did something bare without AC or verify
`;
  assert.equal(checkTaskEvidence(missingVerify).ok, false);

  // Static (test: path) or (AC1) alone without [TEST] pairing or verify:/Verified:/evidence: must fail
  const staticPathOnly = `
# Tasks
- [x] 1.1 Implement feature X (AC1) (test: tests/test_x.py)
- [x] 1.2 Wire feature X (test: tests/test_x.py)
`;
  assert.equal(checkTaskEvidence(staticPathOnly).ok, false);
});

test('verify: auto-runs full repo regression-tests when source files change and fails if legacy tests break', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-reg-test-'));
  try {
    execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['branch', '-M', 'main'], { cwd: tmp, stdio: 'ignore' });

    // Seed repo with a package.json test script that fails on legacy regression
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({
      name: 'demo-repo',
      scripts: { test: 'node -e "process.exit(1)"' },
    }));
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'test'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'app.js'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(tmp, 'test', 'app.test.js'), 'console.log("ok");\n');
    execFileSync('git', ['add', '.'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmp, stdio: 'ignore' });

    const cid = 'add-feature';
    const cdir = path.join(tmp, 'openspec', 'changes', cid);
    fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
    fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'level: "L1"\nworkflowMode: "single-pr"\n');
    fs.writeFileSync(path.join(cdir, 'proposal.md'), '## Why\nAdd feature\n');
    fs.writeFileSync(path.join(cdir, 'tasks.md'), '- [x] 1.1 [TEST] Add test\n  - verify: `node test/app.test.js` -> PASS\n- [x] 1.2 [IMPL] Update app\n');
    fs.writeFileSync(path.join(cdir, 'specs', 'core', 'spec.md'), '## ADDED Requirements\n### Requirement: R1\nSystem SHALL work.\n\n#### Scenario: S1\n- **GIVEN** ready\n- **WHEN** run\n- **THEN** works\n- [ ] AC1: works (test: test/app.test.js)\n');
    execFileSync('git', ['checkout', '-b', `feat/${cid}`], { cwd: tmp, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmp, 'src', 'app.js'), 'export const x = 2;\n');
    fs.writeFileSync(path.join(tmp, 'test', 'app.test.js'), 'console.log("new test passes");\n');
    execFileSync('git', ['add', '.'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat'], { cwd: tmp, stdio: 'ignore' });

    let captured = '';
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk, ...args) => {
      captured += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      return true;
    };
    try {
      runVerify(cid, { repoRoot: tmp, skipOpenspec: true, json: true, ci: false });
      process.exitCode = 0;
    } finally {
      process.stdout.write = origWrite;
    }
    const parsed = JSON.parse(captured);
    const reg = parsed.results.find((r) => r.name === 'regression-tests');
    assert.ok(reg, 'expected regression-tests gate to run');
    assert.equal(reg.status, 'fail');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('parseTaskItems & statusChange --json: returns structured tasks array for IDE/agent panels', () => {
  const sample = `# Tasks
## 1. Backend
- [x] 1.1 [TEST] Add unit test
  - verify: \`npm test\` -> PASS
- [ ] 1.2 [IMPL] Wire handler
`;
  const parsedItems = parseTaskItems(sample);
  assert.deepEqual(parsedItems, [
    { id: '1.1', text: '[TEST] Add unit test', done: true, verified: true, section: '1. Backend' },
    { id: '1.2', text: '[IMPL] Wire handler', done: false, verified: false, section: '1. Backend' },
  ]);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-status-tasks-'));
  try {
    execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['branch', '-M', 'main'], { cwd: tmp, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmp, 'README.md'), '# Repo\n');
    execFileSync('git', ['add', '.'], { cwd: tmp, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmp, stdio: 'ignore' });

    const cdir = path.join(tmp, 'openspec', 'changes', 'demo-tasks');
    fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
    fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'level: "L1"\nworkflowMode: "single-pr"\n');
    fs.writeFileSync(path.join(cdir, 'proposal.md'), '## Why\nDemo\n');
    fs.writeFileSync(path.join(cdir, 'tasks.md'), sample);

    let captured = '';
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk) => {
      captured += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      return true;
    };
    try {
      statusChange('demo-tasks', { repoRoot: tmp, json: true });
    } finally {
      process.stdout.write = origWrite;
    }
    const statusJson = JSON.parse(captured);
    assert.equal(statusJson.tasks.length, 2);
    assert.equal(statusJson.tasks[0].id, '1.1');
    assert.equal(statusJson.tasks[0].done, true);
    assert.equal(statusJson.tasks[0].verified, true);
    assert.equal(statusJson.tasks[1].done, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
