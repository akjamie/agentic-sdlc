import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

const CHILD_SOURCE = `
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const { runChangeDag } = await import(process.argv[2]);

const [repoRoot, slug, logFile] = process.argv.slice(3);

function record(entry) {
  fs.appendFileSync(logFile, JSON.stringify({ slug, pid: process.pid, ...entry }) + '\\n');
}

function commit(worktreePath, relFile, content, msg) {
  const full = path.join(worktreePath, relFile);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  execFileSync('git', ['add', relFile], { cwd: worktreePath, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', msg], { cwd: worktreePath, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath, encoding: 'utf8' }).trim();
}

const res = await runChangeDag(slug, {
  repoRoot,
  concurrency: 1,
  workerPoolCapacity: 1,
  testSlotCapacity: 1,
  executor: async ({ task, worktreePath }) => {
    const start = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 250));
    const rel = task.id.startsWith('A') ? 'src/a/' + task.id + '.js' : 'src/b/' + task.id + '.js';
    const sha = commit(worktreePath, rel, 'export const ' + task.id + ' = true;\\n', 'feat(' + slug + '): ' + task.id);
    record({ event: 'task', taskId: task.id, start, end: Date.now() });
    return { greenCommit: sha };
  },
});

record({
  event: 'done',
  status: res.status,
  maxObservedConcurrency: res.maxObservedConcurrency,
  integrationBranch: res.integrationBranch,
  runId: res.runId,
});
`;

export function writeChildScript() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-e2e-child-'));
  const file = path.join(dir, 'dag-child.mjs');
  fs.writeFileSync(file, CHILD_SOURCE, 'utf8');
  return file;
}

export function runChild({ childScript, runnerUrl, repoRoot, slug, logFile }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [childScript, runnerUrl, repoRoot, slug, logFile], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`child ${slug} exited ${code}: ${err.slice(0, 2000)}`));
    });
  });
}
