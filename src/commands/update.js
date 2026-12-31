import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { exists, ensureDir } from '../lib/fs.js';
import { resolveRepoRoot, openspecDir, OPENSPEC_DIR } from '../lib/paths.js';
import { log } from '../lib/log.js';
import { installSkills, installCommands } from './init.js';
import { ensureGraphify, buildGraph, ensureGitignore } from '../lib/graphify.js';
import { refreshAgents } from '../lib/agents.js';
import { git } from '../lib/git.js';
import {
  HARNESS_LOCK_REL,
  getCliVersion,
  readHarnessLock,
  writeHarnessLock,
  resolveHarnessTools,
  buildHarnessLock,
  resolveHarnessTargetBranch,
} from '../lib/harness-lock.js';

function parseToolsOption(raw) {
  if (!raw) return null;
  const list = String(raw).split(',').map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? list : null;
}

function promptConfirmTarget(targetBranch, source, currentBranch) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const note = currentBranch && currentBranch !== targetBranch
      ? ` (current branch '${currentBranch}' will NOT be modified)`
      : '';
    rl.question(`Target branch: ${targetBranch} [${source}]${note}. Proceed? [Y/n]: `, (ans) => {
      rl.close();
      const norm = String(ans || '').trim().toLowerCase();
      resolve(norm === '' || norm === 'y' || norm === 'yes');
    });
  });
}

function removeWorktreeSafe(repoRoot, wtDir) {
  try {
    git(['worktree', 'remove', '--force', wtDir], repoRoot, { allowFail: true });
  } catch { /* ignore */ }
  try {
    if (exists(wtDir)) fs.rmSync(wtDir, { recursive: true, force: true });
  } catch { /* ignore */ }
  try {
    git(['worktree', 'prune'], repoRoot, { allowFail: true });
  } catch { /* ignore */ }
}

function refreshHarnessFiles(targetDir, { tools, targetBranch, cliVersion }) {
  installSkills(targetDir, tools);
  installCommands(targetDir, tools);
  // In clean worktrees there is no local graphify-out/, so only refresh the routing block
  // and preserve the existing system-status block verbatim.
  refreshAgents(targetDir, { systemStatus: false });
  const lock = buildHarnessLock(targetDir, tools, { targetBranch, cliVersion });
  writeHarnessLock(targetDir, lock);
  return lock;
}

function runGh(args, cwd) {
  return spawnSync('gh', args, { cwd, encoding: 'utf8', shell: false });
}

function openOrReuseHarnessPr({ repoRoot, branchName, targetBranch, cliVersion, tools, prevVersion, statSummary }) {
  const pushRes = spawnSync('git', ['push', '-u', 'origin', branchName], { cwd: repoRoot, encoding: 'utf8' });
  if (pushRes.status !== 0) {
    log.warn(`could not push '${branchName}' to origin: ${(pushRes.stderr || pushRes.stdout || '').trim()}`);
    log.info(`manual next step: git push -u origin ${branchName} && gh pr create --base ${targetBranch} --head ${branchName} --label asdlc:harness-update`);
    return { pushed: false, prUrl: null };
  }

  // Check if an open PR already exists for this branch (Renovate-style reuse)
  const existing = runGh(['pr', 'list', '--head', branchName, '--state', 'open', '--json', 'url', '--limit', '1'], repoRoot);
  if (existing.status === 0 && existing.stdout) {
    try {
      const list = JSON.parse(existing.stdout);
      if (Array.isArray(list) && list[0]?.url) {
        log.ok(`updated existing harness update PR: ${list[0].url}`);
        return { pushed: true, prUrl: list[0].url };
      }
    } catch { /* fall through to create */ }
  }

  const fromLabel = prevVersion ? `v${prevVersion}` : 'untracked';
  const title = `chore(asdlc): update harness to v${cliVersion}`;
  const body = [
    `## 🤖 Agentic SDLC — Harness Update`,
    '',
    `- **Version**: \`${fromLabel}\` → \`v${cliVersion}\``,
    `- **Target Branch**: \`${targetBranch}\``,
    `- **Tools**: ${tools.length > 0 ? tools.map((t) => `\`${t}\``).join(', ') : '`.agents` (default)'}`,
    `- **Lockfile**: \`${HARNESS_LOCK_REL}\``,
    `- **Governance Level**: **L3** (\`HARD_GOV_PLANE\`) — human TL approval required; auto-merge disabled.`,
    '',
    '### Diff Summary',
    '```text',
    statSummary || '(no stat output)',
    '```',
    '',
    '> Isolated PR created by `asdlc update` so harness/skill updates never contaminate active `spec/*` or `feat/*` branches.',
  ].join('\n');

  // Ensure label exists (best-effort)
  runGh(['label', 'create', 'asdlc:harness-update', '--color', '5319E7', '--description', 'Automated ASDLC harness & skills update (L3 governance)'], repoRoot);

  const createRes = runGh([
    'pr', 'create',
    '--base', targetBranch,
    '--head', branchName,
    '--title', title,
    '--body', body,
    '--label', 'asdlc:harness-update',
  ], repoRoot);

  if (createRes.status === 0) {
    const prUrl = (createRes.stdout || '').trim().split(/\r?\n/).pop();
    log.ok(`opened harness update PR: ${prUrl}`);
    return { pushed: true, prUrl };
  }

  // Fallback without label if label permission/creation failed
  const retryRes = runGh([
    'pr', 'create',
    '--base', targetBranch,
    '--head', branchName,
    '--title', title,
    '--body', body,
  ], repoRoot);
  if (retryRes.status === 0) {
    const prUrl = (retryRes.stdout || '').trim().split(/\r?\n/).pop();
    log.ok(`opened harness update PR: ${prUrl}`);
    return { pushed: true, prUrl };
  }

  log.warn(`pushed '${branchName}' but could not open PR via gh: ${(createRes.stderr || createRes.stdout || '').trim()}`);
  log.info(`manual next step: gh pr create --base ${targetBranch} --head ${branchName} --title "${title}"`);
  return { pushed: true, prUrl: null };
}

export async function updateRepo(opts = {}) {
  const repoRoot = resolveRepoRoot(opts);
  const isGit = exists(path.join(repoRoot, '.git'));
  const isSdlc = exists(openspecDir(repoRoot));

  if (!isGit) {
    log.error('Not a Git repository: \'asdlc update\' must be run inside a Git repository.');
    log.info('');
    log.info('💡 To initialize this project for Agentic SDLC, run:');
    log.info('     git init');
    log.info('     asdlc init');
    log.info('');
    log.info('💡 To upgrade your global CLI toolchain instead, run:');
    log.info('     asdlc upgrade --global');
    return 1;
  }

  if (!isSdlc) {
    log.error(`Repository not initialized for Agentic SDLC (missing '${OPENSPEC_DIR}/' directory).`);
    log.info('');
    log.info('💡 To set up Agentic SDLC in this repository (OpenSpec, knowledge graph, and agent skills):');
    log.info('     asdlc init');
    log.info('');
    log.info('💡 To upgrade your global CLI toolchain instead:');
    log.info('     asdlc upgrade');
    return 1;
  }

  log.info('=== Updating Repository SDLC State ===');
  log.info(`Repository: ${repoRoot}`);
  log.info('');

  const cliVersion = getCliVersion();
  const explicitTools = parseToolsOption(opts.tools);

  // 1) Local derived AST knowledge graph (KB / graphify) — NEVER enters git/PR
  if (opts.graph !== false) {
    log.step('rebuilding local codebase AST knowledge graph (graphify)...');
    try {
      const g = ensureGraphify();
      if (g.installed) {
        const b = buildGraph(repoRoot);
        if (b.status === 0) {
          log.ok('rebuilt code knowledge graph -> graphify-out/ (local, bound to HEAD)');
          ensureGitignore(repoRoot);
        } else {
          log.warn('graphify build returned non-zero status (non-fatal)');
        }
      } else {
        log.warn('graphify not installed; skipping knowledge graph rebuild');
      }
    } catch (err) {
      log.warn(`graphify update failed: ${err.message}`);
    }
  }

  // 2) Git-tracked harness plane (skills, commands, AGENTS.md routing, harness.lock)
  if (opts.skills !== false) {
    if (opts.inPlace) {
      log.warn('[WARN] --in-place modifies your current working tree directly. Do NOT mix harness updates into spec/* or feat/* PRs.');
      const existingLock = readHarnessLock(repoRoot);
      const tools = resolveHarnessTools(repoRoot, { explicitTools, lock: existingLock });
      const targetInfo = resolveHarnessTargetBranch(repoRoot, { cliTarget: opts.target });
      refreshHarnessFiles(repoRoot, {
        tools,
        targetBranch: targetInfo.resolved ? targetInfo.branch : null,
        cliVersion,
      });
      refreshAgents(repoRoot, { systemStatus: true });
      log.ok(`refreshed harness in place (v${cliVersion}, tools: ${tools.join(', ') || '.agents'})`);
      log.info('');
      log.ok('Repository SDLC state is fully up to date.');
      return 0;
    }

    const currentBranch = git(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot, { allowFail: true }) || '';
    const hasOrigin = Boolean(git(['remote', 'get-url', 'origin'], repoRoot, { allowFail: true }));
    if (hasOrigin && opts.fetch !== false) {
      git(['fetch', '--quiet', 'origin'], repoRoot, { allowFail: true });
    }

    const targetInfo = resolveHarnessTargetBranch(repoRoot, { cliTarget: opts.target });
    if (!targetInfo.resolved || !targetInfo.branch) {
      log.error('Could not determine target integration branch for harness update PR.');
      log.info('💡 Pass an explicit target branch: asdlc update --target <branch>');
      log.info('   (or set `targetBranch: <branch>` in openspec/config.yaml)');
      return 1;
    }

    const targetBranch = targetInfo.branch;
    const baseRef = targetInfo.baseRef;

    if (currentBranch && currentBranch !== targetBranch) {
      log.info(`Current branch '${currentBranch}' will NOT be modified (harness updates target '${targetBranch}').`);
    }

    if (process.stdin.isTTY && !opts.yes && opts.pr !== false && !opts.target) {
      const ok = await promptConfirmTarget(targetBranch, targetInfo.source, currentBranch);
      if (!ok) {
        log.info('Cancelled. Re-run with `--target <branch>` to choose a different branch.');
        return 0;
      }
    }

    const branchName = `chore/asdlc-update-v${cliVersion}`;
    const wtBase = path.join(repoRoot, '.asdlc', 'worktrees');
    ensureDir(wtBase);
    const wtDir = path.join(wtBase, `harness-update-v${cliVersion}`);

    removeWorktreeSafe(repoRoot, wtDir);
    log.step(`preparing isolated worktree from '${baseRef}' -> '${branchName}'...`);
    const wtRes = spawnSync('git', ['worktree', 'add', '-B', branchName, wtDir, baseRef], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    if (wtRes.status !== 0) {
      log.error(`failed to create isolated worktree: ${(wtRes.stderr || wtRes.stdout || '').trim()}`);
      return 1;
    }

    try {
      const existingLock = readHarnessLock(wtDir);
      const prevVersion = existingLock?.cliVersion || null;
      const tools = resolveHarnessTools(wtDir, { explicitTools, lock: existingLock });

      log.step(`refreshing bundled harness files (v${cliVersion}, tools: ${tools.join(', ') || '.agents'})...`);
      refreshHarnessFiles(wtDir, { tools, targetBranch, cliVersion });

      const statusOut = (git(['status', '--porcelain'], wtDir, { allowFail: true }) || '').trim();
      if (!statusOut) {
        log.ok(`Harness is already up to date (v${cliVersion}). No PR needed.`);
        return 0;
      }

      git(['add', '-A'], wtDir);
      const statSummary = (git(['diff', '--cached', '--stat'], wtDir, { allowFail: true }) || '').trim();
      log.info('');
      log.info(statSummary);
      log.info('');

      const commitMsg = `chore(asdlc): update harness to v${cliVersion}`;
      const commitRes = spawnSync('git', ['commit', '-m', commitMsg], { cwd: wtDir, encoding: 'utf8' });
      if (commitRes.status !== 0) {
        log.error(`failed to commit harness update: ${(commitRes.stderr || commitRes.stdout || '').trim()}`);
        return 1;
      }
      log.ok(`committed '${commitMsg}' on branch '${branchName}'`);

      if (opts.pr === false || !hasOrigin) {
        if (!hasOrigin) {
          log.warn('no remote `origin` configured; committed locally on isolated branch.');
        }
        log.info(`manual next step: git push -u origin ${branchName}`);
        return 0;
      }

      openOrReuseHarnessPr({
        repoRoot: wtDir,
        branchName,
        targetBranch,
        cliVersion,
        tools,
        prevVersion,
        statSummary,
      });
    } finally {
      removeWorktreeSafe(repoRoot, wtDir);
    }
  }

  log.info('');
  log.ok('Repository SDLC state update complete.');
  return 0;
}

export function register(program) {
  program
    .command('update')
    .description('update repository SDLC state: rebuild local graphify KB and open an isolated PR for harness/skills updates')
    .option('--repo-root <path>', 'repository root (default: current repository)')
    .option('--target <branch>', 'target integration branch for the harness update PR (default: config or origin default)')
    .option('--tools <list>', 'comma-separated agent tools to manage (e.g. antigravity,claude); defaults to lockfile or conservative detect')
    .option('--no-skills', 'skip refreshing agent skills/harness')
    .option('--no-graph', 'skip rebuilding local codebase knowledge graph')
    .option('--no-pr', 'commit harness updates on isolated branch without pushing or opening a PR')
    .option('--no-fetch', 'skip fetching origin before creating the isolated worktree')
    .option('-y, --yes', 'skip interactive target branch confirmation')
    .option('--in-place', 'apply harness updates directly in the current working tree (offline/local dev only)')
    .action(async (opts) => {
      process.exitCode = await updateRepo(opts);
    });
}
