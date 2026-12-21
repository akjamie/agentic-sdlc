import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { resolveTrustedTestCommand } from './testing.js';

const JS_RUNNER_SCRIPT_RE = /\b(?:vitest|jest|mocha|ava|tap|tsx\s+--test|node\s+--test)\b/i;
const JS_TEST_SCRIPT_NAMES = ['test', 'test:unit'];
const NODE_TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const PLAYWRIGHT_FILE_RE = /\.(?:spec|test)\.[cm]?[jt]sx?$/i;
const GO_TEST_FILE_RE = /_test\.go$/i;
const PY_TEST_FILE_RE = /(?:^|\/)test_[^/]+\.py$|_test\.py$/i;
const JVM_TEST_FILE_RE = /\.(?:java|kt|scala)$/i;

function sha256(text) {
  return `sha256:${crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')}`;
}

function quoteShellArg(p) {
  return /\s/.test(p) ? `"${p}"` : p;
}

function toPosix(p) {
  return String(p ?? '').replace(/\\/g, '/');
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function isInside(root, dir) {
  const rel = path.relative(root, dir);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function findUp(root, startDir, predicate) {
  let dir = startDir;
  while (isInside(root, dir)) {
    if (predicate(dir)) return dir;
    if (path.resolve(dir) === path.resolve(root)) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function hasAnyFile(dir, names) {
  return names.some((name) => fs.existsSync(path.join(dir, name)));
}

function hasPlaywrightConfig(dir, pkg) {
  return hasAnyFile(dir, ['playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs', 'playwright.config.cjs'])
    || Boolean(pkg?.devDependencies?.['@playwright/test']);
}

function preferredScriptFromRunner(command) {
  const text = String(command || '');
  const runMatch = text.match(/\bnpm\s+run\s+([A-Za-z0-9:_.-]+)/i);
  if (runMatch) return runMatch[1];
  if (/\bnpm\s+test\b/i.test(text)) return 'test';
  return null;
}

function chooseNodeScript(pkg, preferredScript) {
  const scripts = pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  const usable = (name) => typeof scripts[name] === 'string'
    && scripts[name].trim()
    && !/no test specified/i.test(scripts[name]);
  const ordered = [];
  if (preferredScript) ordered.push(preferredScript);
  ordered.push(...JS_TEST_SCRIPT_NAMES);
  for (const name of ordered) {
    if (usable(name)) return name;
  }
  return null;
}

function describeNodeGroup(root, relFile, preferredScript) {
  const abs = path.resolve(root, relFile);
  const pkgDirs = [];
  let dir = path.dirname(abs);
  while (isInside(root, dir)) {
    if (fs.existsSync(path.join(dir, 'package.json'))) pkgDirs.push(dir);
    if (path.resolve(dir) === path.resolve(root)) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (pkgDirs.length === 0) return null;
  // Prefer the nearest package that actually declares a runnable test script/config;
  // this avoids mistaking nested fixture package.json files for the owning workspace.
  let pkgDir = null;
  let pkg = null;
  for (const candidateDir of pkgDirs) {
    const candidatePkg = readJson(path.join(candidateDir, 'package.json'));
    if (!candidatePkg) continue;
    const hasScript = Boolean(chooseNodeScript(candidatePkg, preferredScript));
    const deps = { ...(candidatePkg.dependencies || {}), ...(candidatePkg.devDependencies || {}) };
    const hasRunner = hasScript
      || Boolean(deps.vitest || deps.jest)
      || hasPlaywrightConfig(candidateDir, candidatePkg)
      || hasAnyFile(candidateDir, [
        'vitest.config.ts', 'vitest.config.js', 'vitest.config.mts', 'vitest.config.mjs',
        'jest.config.ts', 'jest.config.js', 'jest.config.cjs', 'jest.config.mjs',
      ]);
    if (hasRunner) {
      pkgDir = candidateDir;
      pkg = candidatePkg;
      break;
    }
  }
  if (!pkgDir) {
    pkgDir = pkgDirs[0];
    pkg = readJson(path.join(pkgDir, 'package.json'));
  }
  if (!pkg) return null;
  const workspace = toPosix(path.relative(root, pkgDir));
  const relFromWs = toPosix(path.relative(pkgDir, abs));
  const isPlaywright = /^(?:e2e|tests?\/e2e)\//i.test(relFromWs)
    && PLAYWRIGHT_FILE_RE.test(relFromWs)
    && hasPlaywrightConfig(pkgDir, pkg);
  if (isPlaywright) {
    return { kind: 'playwright', ecosystem: 'node', workspace, cwd: workspace, runner: 'playwright' };
  }

  const script = chooseNodeScript(pkg, preferredScript);
  if (script) {
    const scriptCmd = String(pkg.scripts[script]);
    return {
      kind: 'package-test',
      ecosystem: 'node',
      workspace,
      cwd: workspace,
      runner: 'script',
      script,
      supportsFiles: JS_RUNNER_SCRIPT_RE.test(scriptCmd),
    };
  }

  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  const hasVitest = Boolean(
    deps.vitest
    || hasAnyFile(pkgDir, ['vitest.config.ts', 'vitest.config.js', 'vitest.config.mts', 'vitest.config.mjs'])
  );
  if (hasVitest) {
    return { kind: 'package-test', ecosystem: 'node', workspace, cwd: workspace, runner: 'vitest' };
  }
  const hasJest = Boolean(
    deps.jest
    || hasAnyFile(pkgDir, ['jest.config.ts', 'jest.config.js', 'jest.config.cjs', 'jest.config.mjs'])
  );
  if (hasJest) {
    return { kind: 'package-test', ecosystem: 'node', workspace, cwd: workspace, runner: 'jest' };
  }
  if (NODE_TEST_FILE_RE.test(relFile) || /\.(?:js|mjs|cjs)$/i.test(relFile)) {
    return { kind: 'package-test', ecosystem: 'node', workspace, cwd: workspace, runner: 'node-test' };
  }
  return null;
}

function describeGroupForFile(root, relFile, preferredScript) {
  const norm = toPosix(relFile);
  if (GO_TEST_FILE_RE.test(norm)) {
    const abs = path.resolve(root, norm);
    const modDir = findUp(root, path.dirname(abs), (dir) => fs.existsSync(path.join(dir, 'go.mod')));
    if (!modDir) return null;
    return { kind: 'go', ecosystem: 'go', workspace: toPosix(path.relative(root, modDir)), cwd: toPosix(path.relative(root, modDir)), runner: 'go' };
  }
  if (PY_TEST_FILE_RE.test(norm)) {
    const abs = path.resolve(root, norm);
    const projDir = findUp(root, path.dirname(abs), (dir) => hasAnyFile(dir, ['pyproject.toml', 'pytest.ini', 'setup.cfg', 'tox.ini'])) || root;
    return { kind: 'pytest', ecosystem: 'python', workspace: toPosix(path.relative(root, projDir)), cwd: toPosix(path.relative(root, projDir)), runner: 'pytest' };
  }
  if (/\.rs$/i.test(norm)) {
    const abs = path.resolve(root, norm);
    const crateDir = findUp(root, path.dirname(abs), (dir) => fs.existsSync(path.join(dir, 'Cargo.toml')));
    if (!crateDir) return null;
    return { kind: 'cargo', ecosystem: 'rust', workspace: toPosix(path.relative(root, crateDir)), cwd: toPosix(path.relative(root, crateDir)), runner: 'cargo' };
  }
  if (JVM_TEST_FILE_RE.test(norm)) {
    const abs = path.resolve(root, norm);
    const buildDir = findUp(root, path.dirname(abs), (dir) => hasAnyFile(dir, ['build.gradle', 'build.gradle.kts', 'pom.xml', 'gradlew', 'mvnw']));
    if (!buildDir) return null;
    return { kind: 'jvm', ecosystem: 'jvm', workspace: toPosix(path.relative(root, buildDir)), cwd: toPosix(path.relative(root, buildDir)), runner: 'jvm' };
  }
  return describeNodeGroup(root, norm, preferredScript);
}

function buildStepForGroup(root, group, files) {
  const cwdAbs = group.cwd ? path.resolve(root, group.cwd) : root;
  const relFiles = [...new Set(files.map((f) => toPosix(path.relative(cwdAbs, path.resolve(root, f)))))].sort();
  const quoted = relFiles.map(quoteShellArg).join(' ');

  if (group.runner === 'playwright') {
    return { command: `npx --no-install playwright test ${quoted}`.trim(), cwd: group.cwd, workspace: group.workspace || null, kind: group.kind, testFiles: files };
  }
  if (group.runner === 'script') {
    const base = group.script === 'test' ? 'npm test' : `npm run ${group.script}`;
    return {
      command: group.supportsFiles && quoted ? `${base} -- ${quoted}` : base,
      cwd: group.cwd,
      workspace: group.workspace || null,
      kind: group.kind,
      testFiles: files,
    };
  }
  if (group.runner === 'vitest') {
    return { command: `npx --no-install vitest run ${quoted}`.trim(), cwd: group.cwd, workspace: group.workspace || null, kind: group.kind, testFiles: files };
  }
  if (group.runner === 'jest') {
    return { command: `npx --no-install jest ${quoted}`.trim(), cwd: group.cwd, workspace: group.workspace || null, kind: group.kind, testFiles: files };
  }
  if (group.runner === 'node-test') {
    return { command: `node --test ${quoted}`.trim(), cwd: group.cwd, workspace: group.workspace || null, kind: group.kind, testFiles: files };
  }
  if (group.runner === 'go') {
    const pkgDirs = [...new Set(files.map((f) => toPosix(path.relative(cwdAbs, path.dirname(path.resolve(root, f))))))].sort();
    const targets = pkgDirs.map((d) => (d === '' || d === '.' ? './' : `./${d}`)).join(' ');
    return { command: `go test ${targets}`.trim(), cwd: group.cwd, workspace: group.workspace || null, kind: group.kind, testFiles: files };
  }
  if (group.runner === 'pytest') {
    return { command: `pytest ${quoted}`.trim(), cwd: group.cwd, workspace: group.workspace || null, kind: group.kind, testFiles: files };
  }
  if (group.runner === 'cargo') {
    return { command: 'cargo test', cwd: group.cwd, workspace: group.workspace || null, kind: group.kind, testFiles: files };
  }
  if (group.runner === 'jvm') {
    const classNames = [...new Set(files.map((f) => path.basename(f).replace(/\.(java|kt|scala)$/i, '')))];
    const hasGradle = hasAnyFile(cwdAbs, ['build.gradle', 'build.gradle.kts', 'gradlew']);
    if (hasGradle) {
      const gradleBin = fs.existsSync(path.join(cwdAbs, 'gradlew'))
        ? (process.platform === 'win32' && fs.existsSync(path.join(cwdAbs, 'gradlew.bat')) ? 'gradlew.bat' : './gradlew')
        : 'gradle';
      const testsArgs = classNames.map((c) => `--tests ${c}`).join(' ');
      return { command: `${gradleBin} test ${testsArgs}`.trim(), cwd: group.cwd, workspace: group.workspace || null, kind: group.kind, testFiles: files };
    }
    const mvnBin = fs.existsSync(path.join(cwdAbs, 'mvnw'))
      ? (process.platform === 'win32' && fs.existsSync(path.join(cwdAbs, 'mvnw.cmd')) ? 'mvnw.cmd' : './mvnw')
      : 'mvn';
    return {
      command: classNames.length > 0 ? `${mvnBin} test -Dtest=${classNames.join(',')}` : `${mvnBin} test`,
      cwd: group.cwd,
      workspace: group.workspace || null,
      kind: group.kind,
      testFiles: files,
    };
  }
  return null;
}

function expandTaskRunnerTemplate(template, { root, groups, files, runnerCommand = '' }) {
  const tpl = String(template || '').trim();
  if (!tpl) return null;
  const usesPlaceholder = /\{(?:workspace|files|repo_files|runner)\}/.test(tpl);
  if (!usesPlaceholder) {
    return [{ command: tpl, cwd: '', workspace: null, kind: 'task-runner', testFiles: files }];
  }
  const units = groups.length > 0
    ? groups
    : [{ workspace: '', cwd: '', kind: 'task-runner', testFiles: files }];
  const steps = [];
  for (const unit of units) {
    const unitFiles = unit.testFiles || files;
    const cwdAbs = unit.cwd ? path.resolve(root, unit.cwd) : root;
    const relFiles = [...new Set(unitFiles.map((f) => toPosix(path.relative(cwdAbs, path.resolve(root, f)))))].sort();
    const repoFiles = [...new Set(unitFiles.map(toPosix))].sort();
    const command = tpl
      .replaceAll('{workspace}', unit.workspace || '')
      .replaceAll('{files}', relFiles.map(quoteShellArg).join(' '))
      .replaceAll('{repo_files}', repoFiles.map(quoteShellArg).join(' '))
      .replaceAll('{runner}', runnerCommand || '');
    steps.push({
      command,
      cwd: unit.cwd || '',
      workspace: unit.workspace || null,
      kind: unit.kind || 'task-runner',
      testFiles: unitFiles,
    });
  }
  return steps;
}

function commandWorkspaceScope(command) {
  const m = String(command || '').match(/(?:--workspace|-w|--prefix)\s+["']?([^\s"']+)["']?/i);
  return m ? toPosix(m[1]).replace(/\/+$/, '') : null;
}

function inferFileWorkspaces(files) {
  const out = new Set();
  for (const f of files) {
    const norm = toPosix(f);
    const parts = norm.split('/');
    if (parts.length >= 3 && (parts[0] === 'packages' || parts[0] === 'apps')) {
      out.add(`${parts[0]}/${parts[1]}`);
    }
  }
  return [...out];
}

function buildTrustedFallback({ files, trusted, trustedError, policyAllowUnstructured, trustedUnstructured }) {
  if (!trusted) throw trustedError || new Error('No trusted test runner configured');
  const knownSingleRunnerRe = /^(?:npm\s+test|npx(?:\s+--no-install)?\s+vitest\s+run|npx\s+jest|node\s+--test)\s*$/i;
  if (files.length > 0 && knownSingleRunnerRe.test(trusted.command)) {
    const quoted = files.map(quoteShellArg).join(' ');
    return {
      source: 'trusted-scoped',
      steps: [{ command: `${trusted.command} ${quoted}`, cwd: '', workspace: null, kind: 'trusted-scoped', testFiles: files }],
      allowUnstructured: (policyAllowUnstructured || trustedUnstructured) || null,
      coveredTestFiles: files,
      uncoveredTestFiles: [],
      coverageMismatch: null,
    };
  }

  const scope = commandWorkspaceScope(trusted.command);
  const taskWorkspaces = inferFileWorkspaces(files);
  const outsideScope = scope
    ? files.filter((f) => {
      const norm = toPosix(f);
      return !(norm === scope || norm.startsWith(`${scope}/`));
    })
    : [];
  const coverageMismatch = scope && outsideScope.length > 0
    ? { policyScope: scope, taskWorkspaces, files: outsideScope }
    : null;
  return {
    source: trusted.source || 'trusted-runner',
    steps: [{ command: trusted.command, cwd: '', workspace: null, kind: 'trusted-runner', testFiles: [] }],
    allowUnstructured: (policyAllowUnstructured || trustedUnstructured) || null,
    coveredTestFiles: [],
    uncoveredTestFiles: coverageMismatch ? outsideScope : [],
    coverageMismatch,
  };
}

/**
 * Resolve a generic, task-scoped test plan.
 *
 * Design boundary:
 *  - `.sdd/policy.yaml` / `openspec/config.yaml` / `package.json` remain project-owned
 *    configuration; this module never embeds project-specific command names.
 *  - Standard workspace/module layouts are auto-discovered from the committed worktree.
 *  - Projects with custom conventions can declare an explicit generic template via
 *    `test.task_runner` with `{workspace}`, `{files}`, `{repo_files}` placeholders.
 *  - The project-level trusted runner remains the fallback and integration gate.
 */
export function resolveTaskTestPlan({
  repoRoot,
  worktreePath,
  baseRef = 'HEAD',
  policy = null,
  changedTestFiles = [],
  commandOverride = null,
  trustedCommandInfo = null,
} = {}) {
  const root = path.resolve(worktreePath);
  const files = [...new Set((changedTestFiles || []).map(toPosix).map((f) => f.trim()).filter(Boolean))];
  const policyAllowUnstructured = policy?.test?.allow_unstructured === true;

  if (commandOverride) {
    return {
      source: 'trusted-override',
      steps: [{ command: String(commandOverride), cwd: '', workspace: null, kind: 'override', testFiles: files }],
      allowUnstructured: null,
      changedTestFiles: files,
      coveredTestFiles: files,
      uncoveredTestFiles: [],
      coverageMismatch: null,
    };
  }

  let trusted = trustedCommandInfo;
  let trustedError = null;
  if (!trusted) {
    try {
      trusted = resolveTrustedTestCommand(repoRoot, { baseRef, worktreePath });
    } catch (err) {
      trustedError = err;
    }
  }
  const trustedUnstructured = Boolean(
    trusted?.source === 'greenfield:allowlisted'
    || String(trusted?.source || '').endsWith(':package.json')
  );
  const preferredScript = preferredScriptFromRunner(policy?.test?.runner || trusted?.command || '');

  // Group changed test files by project module/workspace (works for monorepos and polyglot repos).
  const groups = new Map();
  const ungrouped = [];
  for (const file of files) {
    const desc = describeGroupForFile(root, file, preferredScript);
    if (!desc) {
      ungrouped.push(file);
      continue;
    }
    const key = `${desc.kind}\0${desc.workspace}`;
    if (!groups.has(key)) groups.set(key, { ...desc, testFiles: [] });
    groups.get(key).testFiles.push(file);
  }
  const groupList = [...groups.values()];

  const taskRunner = policy?.test?.task_runner;
  if (typeof taskRunner === 'string' && taskRunner.trim()) {
    const steps = expandTaskRunnerTemplate(taskRunner, {
      root,
      groups: groupList,
      files,
      runnerCommand: policy?.test?.runner || trusted?.command || '',
    });
    if (steps && steps.length > 0) {
      const covered = [...new Set(steps.flatMap((s) => s.testFiles || []))];
      return {
        source: 'policy-task-runner',
        steps,
        allowUnstructured: (policyAllowUnstructured || trustedUnstructured) || null,
        changedTestFiles: files,
        coveredTestFiles: covered,
        uncoveredTestFiles: files.filter((f) => !covered.includes(f)),
        coverageMismatch: null,
      };
    }
  }

  if (files.length > 0 && groupList.length > 0 && ungrouped.length === 0) {
    const steps = groupList.map((g) => buildStepForGroup(root, g, g.testFiles)).filter(Boolean);
    if (steps.length > 0) {
      const covered = [...new Set(steps.flatMap((s) => s.testFiles || []))];
      const nodeOnly = steps.every((s) => s.kind === 'package-test' || s.kind === 'playwright');
      return {
        source: 'workspace-auto',
        steps,
        allowUnstructured: (policyAllowUnstructured || trustedUnstructured || nodeOnly) || null,
        changedTestFiles: files,
        coveredTestFiles: covered,
        uncoveredTestFiles: files.filter((f) => !covered.includes(f)),
        coverageMismatch: null,
      };
    }
  }

  const fallback = buildTrustedFallback({
    files,
    trusted,
    trustedError,
    policyAllowUnstructured,
    trustedUnstructured,
  });
  return { ...fallback, changedTestFiles: files };
}

export function computePlanCommandHash(steps = []) {
  const normalized = steps.map((s) => ({ command: String(s.command || ''), cwd: toPosix(s.cwd || '') }));
  return sha256(JSON.stringify(normalized));
}
