import { execFileSync, spawnSync } from 'node:child_process';
import { exists } from './fs.js';

const GIT_MAX_BUFFER = 128 * 1024 * 1024;

/**
 * Run `git push` with captured stdio so transport progress, ref listings and
 * GitHub's "create a pull request" hint never leak raw into the TUI. The
 * caller prints its own compact status line and only surfaces `detail` on
 * failure (or `output` in --verbose mode).
 */
export function gitPush(args, cwd = process.cwd()) {
  const res = spawnSync('git', ['-c', 'core.quotepath=off', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const raw = [res.stderr, res.stdout].filter(Boolean).join('\n').trim();
  if (!res.error && res.status === 0) {
    return { ok: true, output: raw, detail: '' };
  }
  return {
    ok: false,
    output: raw,
    detail: summarizePushFailure(raw || res.error?.message),
  };
}

export function summarizePushFailure(text, fallback = 'git push failed') {
  const lines = String(text || '')
    .split(/\r?\n|\r/)
    .map((l) => l.trim())
    .filter(Boolean);
  const key = lines.find((l) => /^(fatal|error):|!\s*\[|rejected|denied|does not appear|failed/i.test(l));
  return (key || lines[0] || fallback).slice(0, 240);
}

export function git(args, cwd = process.cwd(), { allowFail = false } = {}) {
  try {
    const fullArgs = ['-c', 'core.quotepath=off', ...args];
    return execFileSync('git', fullArgs, {
      cwd,
      encoding: 'utf8',
      maxBuffer: GIT_MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    if (allowFail) return null;
    const detail = err.stderr ? String(err.stderr).trim() : err.message;
    throw Object.assign(new Error(detail), { code: 'GIT_ERROR', exitCode: 1 });
  }
}

export function isGitRepo(dir) {
  return exists(`${dir}/.git`) && git(['rev-parse', '--is-inside-work-tree'], dir, { allowFail: true }) === 'true';
}

export function headSha(cwd) {
  return git(['rev-parse', 'HEAD'], cwd, { allowFail: true });
}

export function currentBranch(cwd) {
  return git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd, { allowFail: true });
}

export function safeCommit(cwd, message) {
  const userName = git(['config', 'user.name'], cwd, { allowFail: true });
  const userEmail = git(['config', 'user.email'], cwd, { allowFail: true });
  const authorArgs = [];
  if (!userName) authorArgs.push('-c', 'user.name=asdlc-bot');
  if (!userEmail) authorArgs.push('-c', 'user.email=asdlc-bot@example.invalid');
  return git([...authorArgs, 'commit', '-m', message], cwd);
}

export function commitAll(cwd, message) {
  git(['add', '-A'], cwd);
  safeCommit(cwd, message);
  return headSha(cwd);
}

export function tag(cwd, name, { message } = {}) {
  if (message) git(['tag', '-a', name, '-m', message], cwd);
  else git(['tag', name], cwd);
  return name;
}

// TRUE only when `sha` is an ancestor of `ref` (i.e. actually merged into ref).
export function isAncestor(cwd, sha, ref) {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', sha, ref], { cwd, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function commitInfo(cwd, sha) {
  const out = git(['log', '-1', '--format=%an%x09%ae%x09%s', sha], cwd, { allowFail: true });
  if (!out) return null;
  const [name, email, subject] = out.split('\t');
  return { name, email, subject };
}

// TRUE when `relPath` is committed (tracked) in this repo. Used to distinguish a
// committed schema copy (an override) from a CI-materialized working-tree copy.
export function isPathTracked(cwd, relPath) {
  const out = git(['ls-files', '--', relPath], cwd, { allowFail: true });
  return Boolean(out && out.trim());
}

// The last commit on `ref` that touched any of `paths` - this IS the "approved
// commit" (v6 4): path-limited, so review.md/tasks.md commits never move it.
export function lastCommitTouching(cwd, ref, paths = []) {
  if (!paths.length) return null;
  return git(['log', '-1', '--format=%H', ref, '--', ...paths], cwd, { allowFail: true }) || null;
}

// TRUE when the change dir already exists on `ref` (so this is a revision/impl,
// not a first spec PR).
export function changeOnRef(cwd, ref, slug) {
  return Boolean(git(['log', '-1', '--format=%H', ref, '--', `openspec/changes/${slug}/proposal.md`], cwd, { allowFail: true }));
}

/**
 * Batch-reads file contents from a git ref in a single subprocess using `git cat-file --batch`.
 * Returns a Map of filePath -> content string (or null if file does not exist on ref).
 */
export function getBatchGitFiles(cwd = process.cwd(), ref = 'HEAD', filePaths = []) {
  const result = new Map();
  if (!ref || !Array.isArray(filePaths) || filePaths.length === 0 || !isGitRepo(cwd)) return result;
  try {
    const input = filePaths.map((f) => `${ref}:${f.replace(/\\/g, '/')}\n`).join('');
    const raw = execFileSync('git', ['-c', 'core.quotepath=off', 'cat-file', '--batch'], {
      cwd,
      input: Buffer.from(input, 'utf8'),
      maxBuffer: 50 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'ignore']
    });

    let offset = 0;
    for (const f of filePaths) {
      const headerEnd = raw.indexOf(0x0a, offset);
      if (headerEnd === -1) break;
      const header = raw.subarray(offset, headerEnd).toString('utf8');
      offset = headerEnd + 1;

      if (header.endsWith('missing')) {
        result.set(f, null);
        continue;
      }

      const parts = header.split(' ');
      if (parts.length >= 3 && parts[1] === 'blob') {
        const size = parseInt(parts[2], 10);
        const contentBuf = raw.subarray(offset, offset + size);
        result.set(f, contentBuf.toString('utf8'));
        offset += size + 1;
      }
    }
  } catch {
    // If batch cat-file fails, return empty map
  }
  return result;
}

export function resolveDefaultBranch(repoRoot) {
  // Prefer the remote's advertised default branch (origin/HEAD), never hardcode main/master.
  const remoteHead = git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], repoRoot, { allowFail: true });
  if (remoteHead && /^origin\/\S+/.test(remoteHead.trim())) return remoteHead.trim();
  for (const candidate of ['origin/main', 'origin/master', 'main', 'master', 'HEAD']) {
    const existsRef = git(['rev-parse', '--verify', candidate], repoRoot, { allowFail: true });
    if (existsRef) return candidate;
  }
  return 'main';
}
