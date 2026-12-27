import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildSingleSessionPrompt, runSingleSessionChange } from '../src/run/single-session.js';

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-single-session-'));
  const git = (args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);

  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'openspec', 'changes', 'demo-fast', 'specs', 'core'), { recursive: true });

  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'demo-fast',
    type: 'module',
    scripts: { test: 'node --test' },
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'src', 'math.js'), 'export function add(a, b) { return a + b; }\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'test', 'math.test.js'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/math.js';\ntest('add', () => assert.equal(add(1, 2), 3));\n", 'utf8');

  fs.writeFileSync(
    path.join(dir, 'openspec', 'changes', 'demo-fast', 'proposal.md'),
    '## Impact\n```yaml\npaths:\n  - src/**\n  - test/**\n```\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'openspec', 'changes', 'demo-fast', 'tasks.md'),
    '- [ ] T1: Add sub()\n- [ ] T2: Add mul()\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'openspec', 'changes', 'demo-fast', 'specs', 'core', 'spec.md'),
    '### Requirement: Arithmetic\n- [ ] AC1: sub works\n- [ ] AC2: mul works\n',
    'utf8'
  );

  git(['add', '.']);
  git(['commit', '-m', 'init']);
  git(['checkout', '-b', 'impl/demo-fast']);
  return dir;
}

test('buildSingleSessionPrompt includes impact, scope digest, tasks, and locked specs', () => {
  const prompt = buildSingleSessionPrompt({
    slug: 'demo-fast',
    repoRoot: '/tmp/repo',
    specsText: '### specs/core/spec.md\nAC1: sub works',
    tasksText: '- [ ] T1: Add sub()\n- [ ] T2: Add mul()',
    impactPaths: ['src/**', 'test/**'],
    scopeDigest: ['src/math.js (add)'],
  });
  assert.match(prompt, /single session/i);
  assert.match(prompt, /src\/math\.js \(add\)/);
  assert.match(prompt, /T1: Add sub\(\)/);
  assert.match(prompt, /T2: Add mul\(\)/);
  assert.match(prompt, /AC1: sub works/);
});

test('runSingleSessionChange executes 1 impl session, 1 trusted test, and 1 independent review', async () => {
  const repoRoot = makeTempRepo();
  const callLogPath = path.join(repoRoot, '.sdd-calls.txt');
  const script = `
    const fs = require('fs');
    const path = require('path');
    let d = '';
    process.stdin.on('data', (c) => d += c);
    process.stdin.on('end', () => {
      if (d.includes('Review') || d.includes('verdict') || d.includes('Independent')) {
        fs.appendFileSync(${JSON.stringify(callLogPath)}, 'review\\n');
        console.log(JSON.stringify({ sessionId: 'rev-1', text: 'Looks good.\\n\\nverdict: APPROVE\\n' }));
      } else {
        fs.appendFileSync(${JSON.stringify(callLogPath)}, 'impl\\n');
        fs.writeFileSync('src/math.js', 'export function add(a, b) { return a + b; }\\nexport function sub(a, b) { return a - b; }\\n');
        console.log(JSON.stringify({ sessionId: 'impl-1', text: 'done' }));
      }
    });
  `;
  const adapter = {
    id: 'mock-single-session',
    command: process.execPath,
    useStdin: true,
    probeArgs: ['-e', 'console.log("mock-single-session 1.0.0")'],
    buildArgs: () => ['-e', script],
    parseOutput: (stdout) => {
      const parsed = JSON.parse(stdout.trim());
      return { text: parsed.text, sessionId: parsed.sessionId };
    },
  };

  try {
    const out = await runSingleSessionChange({
      repoRoot,
      slug: 'demo-fast',
      baseRef: 'main',
      hCfg: { harness: 'opencode', implModel: null, reviewHarness: 'opencode', reviewModel: null },
      opts: { quiet: true },
      adapterOverride: adapter,
    });
    assert.equal(out.exitCode, 0);
    assert.equal(out.status, 'completed');
    assert.equal(out.review?.verdict, 'APPROVE');

    const calls = fs.readFileSync(callLogPath, 'utf8').trim().split(/\r?\n/);
    assert.deepEqual(calls, ['impl', 'review'], 'expected exactly 1 impl call and 1 review call');
    assert.ok(out.evidencePath && fs.existsSync(out.evidencePath), 'expected single-session.json evidence');
    const ev = JSON.parse(fs.readFileSync(out.evidencePath, 'utf8'));
    assert.equal(ev.mode, 'single-session');
    assert.equal(ev.headSha, out.headSha);
    assert.equal(ev.testExitCode, 0);
    assert.ok(ev.reportDigest && ev.commandHash);
    assert.equal(ev.review?.verdict, 'APPROVE');

    const tasksAfter = fs.readFileSync(path.join(repoRoot, 'openspec', 'changes', 'demo-fast', 'tasks.md'), 'utf8');
    assert.doesNotMatch(tasksAfter, /^\s*-\s*\[\s\]/m, 'all tasks.md checkboxes should be marked [x]');
    assert.match(tasksAfter, /trusted test suite passed/i);

    // Regression: runReviewFixLoop writes runner-events.jsonl; verify must still validate single-session.json when tasks.yaml is absent.
    const sddDir = path.join(repoRoot, '.sdd', 'changes', 'demo-fast');
    fs.writeFileSync(path.join(sddDir, 'runner-events.jsonl'), `${JSON.stringify({ type: 'review_finished', verdict: 'APPROVE', ts: new Date().toISOString() })}\n`, 'utf8');
    assert.equal(fs.existsSync(path.join(sddDir, 'tasks.yaml')), false);
    const binPath = path.resolve(process.cwd(), 'bin', 'asdlc.js');
    let stdout = '';
    try {
      stdout = execFileSync(process.execPath, [
        binPath, 'verify', 'demo-fast',
        '--repo-root', repoRoot,
        '--base', 'main',
        '--head', 'HEAD',
        '--protected-branch', 'main',
        '--skip-openspec',
        '--skip-external',
        '--json',
      ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      stdout = err.stdout?.toString?.() ?? '';
    }
    const report = JSON.parse(stdout);
    const eb = report.results.find((r) => r.name === 'evidence-binding');
    const rc = report.results.find((r) => r.name === 'review-credential');
    assert.equal(eb?.status, 'pass', `expected evidence-binding pass, got ${JSON.stringify(eb)}`);
    assert.match(eb?.detail || '', /single-session verified/i);
    assert.equal(rc?.status, 'pass', `expected review-credential pass, got ${JSON.stringify(rc)}`);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
});
