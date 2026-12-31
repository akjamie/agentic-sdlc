import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { exists, ensureDir, readText, writeText, listDir, walkFiles } from './fs.js';
import { packageRoot, skillsAssetDir, commandsAssetDir, openspecDir } from './paths.js';
import { builtinSchemaVersion } from './schema.js';
import { TOOL_REGISTRY, detectTools } from './tools.js';
import { git, resolveDefaultBranch } from './git.js';

export const HARNESS_LOCK_REL = '.asdlc/harness.lock';

let _cachedCliVersion = null;
export function getCliVersion() {
  if (_cachedCliVersion) return _cachedCliVersion;
  try {
    const pkg = JSON.parse(readText(path.join(packageRoot, 'package.json')));
    _cachedCliVersion = String(pkg.version || '0.0.0');
  } catch {
    _cachedCliVersion = '0.0.0';
  }
  return _cachedCliVersion;
}

export function sha256Buffer(buf) {
  return `sha256:${crypto.createHash('sha256').update(buf).digest('hex')}`;
}

export function sha256File(absPath) {
  return sha256Buffer(fs.readFileSync(absPath));
}

export function harnessLockPath(repoRoot) {
  return path.join(repoRoot, HARNESS_LOCK_REL);
}

export function readHarnessLock(repoRoot) {
  const p = harnessLockPath(repoRoot);
  if (!exists(p)) return null;
  try {
    const parsed = JSON.parse(readText(p));
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeHarnessLock(repoRoot, lock) {
  const p = harnessLockPath(repoRoot);
  ensureDir(path.dirname(p));
  writeText(p, `${JSON.stringify(lock, null, 2)}\n`);
  return p;
}

function bundledSkillNames() {
  if (!exists(skillsAssetDir)) return [];
  return listDir(skillsAssetDir).filter((d) => d.isDirectory()).map((d) => d.name).sort();
}

function bundledCommandStems() {
  if (!exists(commandsAssetDir)) return [];
  return listDir(commandsAssetDir)
    .filter((d) => !d.isDirectory() && d.name.endsWith('.md'))
    .map((d) => d.name.replace(/\.md$/, ''))
    .sort();
}

/**
 * Resolve which agent tool IDs `asdlc update` should manage.
 * Precedence: explicit `--tools` > existing `harness.lock` > conservative auto-detect.
 * Conservative auto-detect prevents `.github/` (present on every GitHub repo for workflows)
 * from silently installing 30+ Copilot skill/prompt files unless Copilot artifacts already exist.
 */
export function resolveHarnessTools(repoRoot, { explicitTools = null, lock = null } = {}) {
  if (Array.isArray(explicitTools) && explicitTools.length > 0) {
    return Array.from(new Set(explicitTools.map((t) => String(t).trim().toLowerCase()).filter(Boolean))).sort();
  }
  if (lock && Array.isArray(lock.tools) && lock.tools.length > 0) {
    return Array.from(new Set(lock.tools.map((t) => String(t).trim().toLowerCase()).filter(Boolean))).sort();
  }
  const detected = detectTools(repoRoot);
  return detected
    .filter((id) => {
      if (id === 'github-copilot') {
        return exists(path.join(repoRoot, '.github', 'prompts'))
          || exists(path.join(repoRoot, '.github', 'skills'))
          || exists(path.join(repoRoot, '.github', 'copilot-instructions.md'));
      }
      return true;
    })
    .sort();
}

/**
 * Collect repo-relative paths of all bundled harness files installed for the given tools.
 * Only tracks bundled skill/command names so user-authored custom skills are untouched.
 */
export function collectHarnessFiles(repoRoot, tools = []) {
  const skillNames = bundledSkillNames();
  const cmdStems = bundledCommandStems();

  const skillDirs = new Set(['.agents/skills']);
  const commandDirs = new Set();

  if (exists(path.join(repoRoot, '.antigravity'))) {
    skillDirs.add('.antigravity/skills');
  }
  if (exists(path.join(repoRoot, '.agents', 'workflows'))) {
    commandDirs.add('.agents/workflows');
  }

  for (const id of tools) {
    const def = TOOL_REGISTRY[id];
    if (!def) continue;
    if (def.skillsDir) skillDirs.add(def.skillsDir);
    if (def.commandsDir) commandDirs.add(def.commandsDir);
  }

  const found = new Set();

  for (const sDir of skillDirs) {
    for (const name of skillNames) {
      const skillRoot = path.join(repoRoot, sDir, name);
      if (!exists(skillRoot)) continue;
      for (const rel of walkFiles(skillRoot)) {
        found.add(`${sDir}/${name}/${rel}`.replace(/\\/g, '/'));
      }
    }
  }

  for (const cDir of commandDirs) {
    const absDir = path.join(repoRoot, cDir);
    if (!exists(absDir)) continue;
    for (const entry of listDir(absDir)) {
      if (entry.isDirectory()) continue;
      const matchesStem = cmdStems.some((stem) =>
        entry.name === `${stem}.md` ||
        entry.name === `${stem}.prompt.md` ||
        entry.name === `${stem}.toml`
      );
      if (matchesStem) {
        found.add(`${cDir}/${entry.name}`.replace(/\\/g, '/'));
      }
    }
  }

  return Array.from(found).sort();
}

/**
 * Build a deterministic `.asdlc/harness.lock` object for the current repo state.
 */
export function buildHarnessLock(repoRoot, tools = [], { targetBranch = null, cliVersion = getCliVersion(), schemaVersion = null } = {}) {
  const relFiles = collectHarnessFiles(repoRoot, tools);
  const files = {};
  for (const rel of relFiles) {
    const abs = path.join(repoRoot, rel);
    if (exists(abs)) {
      files[rel] = sha256File(abs);
    }
  }

  const resolvedSchema = schemaVersion !== null ? String(schemaVersion) : String(builtinSchemaVersion() || '1');
  const lock = {
    lockVersion: 1,
    cliVersion: String(cliVersion),
    schemaVersion: resolvedSchema,
    tools: Array.from(new Set(tools)).sort(),
    files,
  };
  if (targetBranch) {
    lock.targetBranch = String(targetBranch).replace(/^origin\//, '');
  }
  return lock;
}

/**
 * Compare `.asdlc/harness.lock` against live repo files and installed CLI version.
 */
export function checkHarnessDrift(repoRoot, { cliVersion = getCliVersion() } = {}) {
  const lock = readHarnessLock(repoRoot);
  if (!lock) {
    return {
      status: 'missing',
      cliVersion,
      lock: null,
      modifiedFiles: [],
      missingFiles: [],
      detail: `no ${HARNESS_LOCK_REL} (run \`asdlc update\` to initialize lockfile)`,
    };
  }

  const modifiedFiles = [];
  const missingFiles = [];
  const lockFiles = lock.files && typeof lock.files === 'object' ? lock.files : {};

  for (const [rel, expectedHash] of Object.entries(lockFiles)) {
    const abs = path.join(repoRoot, rel);
    if (!exists(abs)) {
      missingFiles.push(rel);
      continue;
    }
    const actual = sha256File(abs);
    if (actual !== expectedHash) {
      modifiedFiles.push(rel);
    }
  }

  if (modifiedFiles.length > 0 || missingFiles.length > 0) {
    const parts = [];
    if (modifiedFiles.length > 0) parts.push(`${modifiedFiles.length} modified`);
    if (missingFiles.length > 0) parts.push(`${missingFiles.length} missing`);
    return {
      status: 'modified',
      cliVersion,
      lock,
      modifiedFiles,
      missingFiles,
      detail: `harness files drifted from lock (${parts.join(', ')})`,
    };
  }

  if (lock.cliVersion && lock.cliVersion !== cliVersion) {
    return {
      status: 'outdated',
      cliVersion,
      lock,
      modifiedFiles: [],
      missingFiles: [],
      detail: `lock v${lock.cliVersion} != installed CLI v${cliVersion} (run \`asdlc update\`)`,
    };
  }

  return {
    status: 'up-to-date',
    cliVersion,
    lock,
    modifiedFiles: [],
    missingFiles: [],
    detail: `v${cliVersion} (${Object.keys(lockFiles).length} files locked)`,
  };
}

function readConfiguredTargetBranch(repoRoot) {
  const cfgPath = path.join(openspecDir(repoRoot), 'config.yaml');
  if (exists(cfgPath)) {
    const raw = readText(cfgPath);
    const m = raw.match(/^\s*(?:targetBranch|defaultBranch)\s*:\s*['"]?([^\s'"#]+)['"]?\s*$/m);
    if (m && m[1]) return m[1];
  }
  const lock = readHarnessLock(repoRoot);
  if (lock && typeof lock.targetBranch === 'string' && lock.targetBranch.trim()) {
    return lock.targetBranch.trim();
  }
  return null;
}

/**
 * Resolve the integration target branch for a harness update PR.
 * Precedence:
 *   1. CLI `--target <branch>`
 *   2. `openspec/config.yaml` (`targetBranch` / `defaultBranch`) or `.asdlc/harness.lock` (`targetBranch`)
 *   3. `origin/HEAD` -> `origin/main` -> `origin/master` -> `main` -> `master`
 * Never falls back to a feature/spec branch (`spec/*`, `feat/*`).
 */
export function resolveHarnessTargetBranch(repoRoot, { cliTarget = null } = {}) {
  if (cliTarget && String(cliTarget).trim()) {
    const clean = String(cliTarget).trim().replace(/^origin\//, '');
    const remoteRef = git(['rev-parse', '--verify', `origin/${clean}`], repoRoot, { allowFail: true });
    return {
      branch: clean,
      baseRef: remoteRef ? `origin/${clean}` : clean,
      source: 'cli --target',
      resolved: true,
    };
  }

  const configured = readConfiguredTargetBranch(repoRoot);
  if (configured) {
    const clean = configured.replace(/^origin\//, '');
    const remoteRef = git(['rev-parse', '--verify', `origin/${clean}`], repoRoot, { allowFail: true });
    return {
      branch: clean,
      baseRef: remoteRef ? `origin/${clean}` : clean,
      source: 'config',
      resolved: true,
    };
  }

  const def = resolveDefaultBranch(repoRoot);
  if (!def || def === 'HEAD') {
    return {
      branch: null,
      baseRef: null,
      source: 'unresolved',
      resolved: false,
    };
  }
  const clean = def.replace(/^origin\//, '');
  const remoteRef = git(['rev-parse', '--verify', `origin/${clean}`], repoRoot, { allowFail: true });
  return {
    branch: clean,
    baseRef: remoteRef ? `origin/${clean}` : def,
    source: def.startsWith('origin/') ? 'origin default' : 'local default',
    resolved: true,
  };
}
