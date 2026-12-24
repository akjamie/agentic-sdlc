import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runReviewCommand } from '../src/commands/review.js';

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-review-cmd-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  fs.mkdirSync(path.join(dir, 'openspec', 'changes', 'demo-change'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'openspec', 'changes', 'demo-change', '.openspec.yaml'),
    'schema: spec-driven\n',
    'utf8'
  );
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

test('runReviewCommand uses forge.fetchThreads (not fetchPullRequest) for PR targets', async () => {
  const repoRoot = makeTempRepo();
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  const prevCwd = process.cwd();
  let fetchCalledWith = null;

  const mockForge = {
    fetchThreads(args) {
      fetchCalledWith = args;
      return {
        headRefName: 'asdlc/int/demo-change/run-abc',
        headRefOid: headSha,
        baseRefName: 'v2',
        threads: [],
        reviewThreads: [],
      };
    },
  };

  try {
    process.chdir(repoRoot);
    const code = await runReviewCommand('68', {
      forge: mockForge,
      json: true,
      quiet: true,
      adapterOverride: {
        id: 'mock-review',
        command: process.execPath,
        useStdin: true,
        probeArgs: ['-e', 'console.log("mock-review 1.0.0")'],
        buildArgs: () => ['-e', 'console.log(JSON.stringify({ sessionId: "rev-1", text: "Looks good.\\n\\nverdict: APPROVE\\n" }))'],
        parseOutput: (stdout) => {
          const parsed = JSON.parse(stdout.trim());
          return { text: parsed.text, sessionId: parsed.sessionId };
        },
      },
    });

    assert.equal(code, 0);
    assert.deepEqual(fetchCalledWith, { pr: '68' });
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
});
