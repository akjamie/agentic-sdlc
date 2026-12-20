import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createSpecPR } from '../src/commands/pr.js';
import { mergeChange } from '../src/commands/approve.js';
import { applyGuard } from '../src/commands/apply.js';
import { installSchema } from '../src/lib/schema.js';

installSchema();

function tmpRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-pr-test-'));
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
  fs.writeFileSync(path.join(dir, '.openspec.yaml'), `schema: agentic-repo-change\n`);
  fs.writeFileSync(path.join(dir, 'proposal.md'), '# Proposal: User Authentication With JWT\n\n## Why\nNeed secure JWT auth.\n\n## Capabilities\n- New auth capability\n');
  fs.writeFileSync(path.join(dir, 'explore.md'), '# Explore\n\n> generatedAt: 2026-01-01T00:00:00Z\n');
  fs.writeFileSync(path.join(dir, 'tasks.md'), '# Tasks\n\n- [ ] 1.1 implement (AC1) verify: test/auth.test.js\n');
  fs.writeFileSync(path.join(dir, 'specs', 'demo-cap', 'spec.md'),
    `# Spec Delta\n\n## Purpose\nA demo capability that exercises the BDD and AC quality harness.\n\n## ADDED Requirements\n\n### Requirement: Login\nThe system SHALL authenticate users.\n\n#### Scenario: Success\n- **GIVEN** credentials\n- **WHEN** submitted\n- **THEN** returns token\n\n**Acceptance criteria**\n- [ ] AC1: token returned (test: test/auth.test.js)\n\n## Constraints & NFRs\n\n## Out of Scope\n\n## Test Strategy\nUnit tests.\n`);
  return dir;
}

test('pr: resolves default targetBranch when omitted and blocks self-PR from main', async () => {
  const repo = tmpRepo();
  scaffold(repo, 'AUTH-1');
  await assert.rejects(
    async () => createSpecPR('AUTH-1', null, { repoRoot: repo }),
    /cannot create a PR from 'main' into itself/,
  );
});

test('pr: fails when trying to PR from branch into itself', async () => {
  const repo = tmpRepo();
  scaffold(repo, 'AUTH-1');
  await assert.rejects(
    async () => createSpecPR('AUTH-1', 'main', { repoRoot: repo }),
    /cannot create a PR from 'main' into itself/,
  );
});

test('pr: succeeds on feature branch and extracts title from proposal.md', async () => {
  const repo = tmpRepo();
  scaffold(repo, 'AUTH-1');
  execFileSync('git', ['checkout', '-b', 'spec/auth-1'], { cwd: repo });

  const res = await createSpecPR('AUTH-1', 'main', { repoRoot: repo });
  assert.equal(res.slug, 'auth-1');
  assert.equal(res.type, 'spec');
  assert.equal(res.targetBranch, 'main');
  assert.equal(res.title, 'spec(auth-1): User Authentication With JWT');
  assert.deepEqual(res.labels, ['asdlc:spec-review', 'spec']);
});

test('pr: blocks implementation PR when verification fails (tasks unchecked / unverified)', async () => {
  const { createPR } = await import('../src/commands/pr.js');
  const repo = tmpRepo();
  scaffold(repo, 'AUTH-1');
  execFileSync('git', ['checkout', '-b', 'impl/auth-1'], { cwd: repo });

  // Pure auto-detection: detects 'impl' from impl/ branch, runs verify pre-flight
  await assert.rejects(
    async () => createPR('AUTH-1', 'main', { repoRoot: repo }),
    /implementation verification failed/
  );
});

test('pr: succeeds for implementation PR when verified and attaches asdlc:impl-review labels', async () => {
  const { createPR } = await import('../src/commands/pr.js');
  const repo = tmpRepo();
  const dir = scaffold(repo, 'AUTH-1');

  // Mark task as checked and write initial test
  fs.writeFileSync(path.join(dir, 'tasks.md'), '# Tasks\n\n- [x] 1.1 implement (AC1) verify: test/auth.test.js\n');
  fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'test', 'auth.test.js'), '// pass\n');

  // 1. Commit spec on main
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'spec commit'], { cwd: repo });
  const specSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

  // 2. Mark ready_for_impl in .openspec.yaml and commit on main
  fs.writeFileSync(path.join(dir, '.openspec.yaml'), `schema: agentic-repo-change\nspecSha: "${specSha}"\nstatus: ready_for_impl\n`);
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'approved spec'], { cwd: repo });

  // 3. Checkout impl branch and implement source + test
  execFileSync('git', ['checkout', '-qb', 'impl/auth-1'], { cwd: repo });
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'auth.js'), 'export const auth = true;\n');
  fs.writeFileSync(path.join(repo, 'test', 'auth.test.js'), '// updated pass\n');
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'impl: add auth src and test'], { cwd: repo });

  // Pure auto-detection: NO type specified!
  const res = await createPR('AUTH-1', 'main', {
    repoRoot: repo,
    skipOpenspec: true,
    skipExternal: true,
  });
  assert.equal(res.slug, 'auth-1');
  assert.equal(res.type, 'impl');
  assert.equal(res.title, 'impl(auth-1): User Authentication With JWT');
  assert.deepEqual(res.labels, ['asdlc:impl-review', 'impl']);
});

test('applyGuard fails fast if Spec PR is not merged into targetBranch, passes after merge', () => {
  const repo = tmpRepo();
  scaffold(repo, 'AUTH-1');
  execFileSync('git', ['checkout', '-b', 'feat/auth-1'], { cwd: repo });
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'spec(auth-1): add spec'], { cwd: repo });

  // Track A approve MUST fail before Spec PR is merged into main
  assert.throws(
    () => mergeChange('AUTH-1', { repoRoot: repo }),
    /Spec PR must be approved and merged/
  );

  // Fail-fast guard: applyGuard MUST fail if not merged into main
  assert.throws(
    () => applyGuard('AUTH-1', { repoRoot: repo, targetBranch: 'main' }),
    /not approved yet/
  );

  // Merge feature branch to main (simulating Spec PR merge)
  execFileSync('git', ['checkout', 'main'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'merge', 'feat/auth-1', '--no-ff', '-m', 'merge: spec pr'], { cwd: repo });

  // Now approve succeeds on main
  const approved = mergeChange('AUTH-1', { repoRoot: repo });
  assert.deepEqual(approved, ['auth-1']);

  execFileSync('git', ['checkout', 'feat/auth-1'], { cwd: repo });

  // Now applyGuard succeeds!
  const exit = applyGuard('AUTH-1', { repoRoot: repo, targetBranch: 'main' });
  assert.equal(exit, 0);
});

test('parseRemoteUrl parses SSH and HTTPS remotes for GitHub and GitLab', async () => {
  const { parseRemoteUrl } = await import('../src/commands/pr.js');

  const ghSsh = parseRemoteUrl('git@github.com:akjamie/agentic-sdlc.git');
  assert.equal(ghSsh.host, 'github.com');
  assert.equal(ghSsh.repoPath, 'akjamie/agentic-sdlc');
  assert.equal(ghSsh.isGitHub, true);

  const ghHttps = parseRemoteUrl('https://github.com/my-org/my-project.git');
  assert.equal(ghHttps.host, 'github.com');
  assert.equal(ghHttps.repoPath, 'my-org/my-project');
  assert.equal(ghHttps.isGitHub, true);

  const glSsh = parseRemoteUrl('git@gitlab.com:enterprise/team/repo.git');
  assert.equal(glSsh.host, 'gitlab.com');
  assert.equal(glSsh.repoPath, 'enterprise/team/repo');
  assert.equal(glSsh.isGitLab, true);

  // Enterprise on-premise GitHub Enterprise Server
  const ghes = parseRemoteUrl('git@github.corp.internal:infra/agentic-sdlc.git');
  assert.equal(ghes.host, 'github.corp.internal');
  assert.equal(ghes.repoPath, 'infra/agentic-sdlc');
  assert.equal(ghes.isGitHub, true);

  // Enterprise on-premise GitLab with custom port and http protocol
  const onPremGl = parseRemoteUrl('http://code.internal.net:8080/group/project.git', { platform: 'gitlab' });
  assert.equal(onPremGl.host, 'code.internal.net:8080');
  assert.equal(onPremGl.protocol, 'http:');
  assert.equal(onPremGl.repoPath, 'group/project');
  assert.equal(onPremGl.isGitLab, true);

  assert.equal(parseRemoteUrl(null), null);
  assert.equal(parseRemoteUrl(''), null);
});

test('ASDLC_LABELS and ensureRemoteLabels are properly exported and robust', async () => {
  const { ASDLC_LABELS, ensureRemoteLabels } = await import('../src/commands/pr.js');
  assert.ok(ASDLC_LABELS['asdlc:spec-review']);
  assert.ok(ASDLC_LABELS['asdlc:impl-review']);
  assert.ok(ASDLC_LABELS['spec']);
  assert.ok(ASDLC_LABELS['impl']);
  assert.equal(ASDLC_LABELS['asdlc:spec-review'].color, '1d76db');
  assert.equal(ASDLC_LABELS['asdlc:impl-review'].color, '5319e7');

  // Should run safely without throwing even in a temp repo without gh remote
  const repo = tmpRepo();
  assert.doesNotThrow(() => {
    ensureRemoteLabels(repo);
  });
});

test('pr: records PR metadata as a clean commit instead of leaving the checkout dirty', async () => {
  const { createPR } = await import('../src/commands/pr.js');
  const repo = tmpRepo();
  scaffold(repo, 'META-1');
  execFileSync('git', ['checkout', '-b', 'spec/meta-1'], { cwd: repo });
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'spec(meta-1): add spec'], { cwd: repo });

  const res = await createPR('META-1', 'main', { repoRoot: repo });
  assert.equal(res.type, 'spec');
  const status = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim();
  assert.equal(status, '', 'createPR must not leave .openspec.yaml metadata uncommitted');
  const logOut = execFileSync('git', ['log', '-1', '--format=%s'], { cwd: repo, encoding: 'utf8' }).trim();
  assert.match(logOut, /chore\(meta-1\): record PR metadata/);
});

test('createPR resolves default targetBranch when omitted (does not fail with MISSING_TARGET_BRANCH)', async () => {
  const { createPR } = await import('../src/commands/pr.js');
  const repo = tmpRepo();
  scaffold(repo, 'DEF-1');
  execFileSync('git', ['checkout', '-b', 'feat/def-1'], { cwd: repo });
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-qm', 'spec(def-1): add spec'], { cwd: repo });

  // No targetBranch passed; should resolve 'main' and proceed cleanly
  const res = await createPR('DEF-1', undefined, { repoRoot: repo });
  assert.equal(res.type, 'spec');
});

test('createPR fails fast when origin remote is configured and git push fails', async () => {
  const { createPR } = await import('../src/commands/pr.js');
  const repo = tmpRepo();
  scaffold(repo, 'PUSH-FAIL-1');
  execFileSync('git', ['remote', 'add', 'origin', path.join(repo, 'non-existent-remote.git')], { cwd: repo });
  execFileSync('git', ['checkout', '-b', 'spec/push-fail-1'], { cwd: repo });

  await assert.rejects(
    async () => createPR('PUSH-FAIL-1', 'main', { repoRoot: repo }),
    (err) => /git push to origin failed/.test(err.message) && !err.message.includes('\n'),
  );
});

async function captureStd(fn) {
  const out = [];
  const err = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = (chunk) => { out.push(String(chunk)); return true; };
  process.stderr.write = (chunk) => { err.push(String(chunk)); return true; };
  try {
    await fn();
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
  return { stdout: out.join(''), stderr: err.join('') };
}

test('pr: git push transport output stays out of default TUI, expands with --verbose, and fails compactly', async () => {
  const { createPR } = await import('../src/commands/pr.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-pr-push-tui-'));
  const remote = path.join(root, 'remote.git');
  const repo = path.join(root, 'repo');
  try {
    execFileSync('git', ['init', '-q', '--bare', remote], { cwd: root });
    fs.mkdirSync(repo);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'README.md'), '# test\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo });
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: repo });
    execFileSync('git', ['push', '-qu', 'origin', 'main'], { cwd: repo });

    scaffold(repo, 'PUSH-TUI-1');
    execFileSync('git', ['checkout', '-qb', 'spec/push-tui-1'], { cwd: repo });
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'spec(push-tui-1): add spec'], { cwd: repo });

    const normal = await captureStd(() => createPR('PUSH-TUI-1', 'main', { repoRoot: repo }));
    assert.match(normal.stdout, /pushing branch 'spec\/push-tui-1' to origin/);
    assert.match(normal.stdout, /pushed branch 'spec\/push-tui-1' to origin/);
    assert.doesNotMatch(normal.stdout, /Enumerating objects|Counting objects|Delta compression|Writing objects|remote: Create a pull request|\* \[new branch\]/);
    assert.doesNotMatch(normal.stderr, /Enumerating objects|remote: Create a pull request/);

    // Verbose expands the captured transport summary under the TUI line.
    fs.appendFileSync(path.join(repo, 'openspec', 'changes', 'push-tui-1', 'proposal.md'), '\n');
    const verbose = await captureStd(() => createPR('PUSH-TUI-1', 'main', { repoRoot: repo, verbose: true }));
    assert.match(verbose.stdout, /pushed branch 'spec\/push-tui-1' to origin/);
    assert.match(verbose.stdout, /^\s+To /m);

    // Failure detail is a single compact line, never the raw multi-line git dump.
    execFileSync('git', ['remote', 'set-url', 'origin', path.join(root, 'missing.git')], { cwd: repo });
    fs.appendFileSync(path.join(repo, 'openspec', 'changes', 'push-tui-1', 'proposal.md'), '\n');
    const failed = await captureStd(async () => {
      await assert.rejects(
        () => createPR('PUSH-TUI-1', 'main', { repoRoot: repo }),
        (err) => /git push to origin failed: /.test(err.message) && !err.message.includes('\n'),
      );
    });
    assert.doesNotMatch(failed.stdout, /Enumerating objects|remote: Create a pull request/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});



