import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { git } from '../lib/git.js';
import { parseYaml } from '../lib/yaml.js';
import { loadPolicyFromRef, POLICY_REL } from '../lib/policy.js';
import { isTestFile, isSourceFile } from '../lib/tdd.js';
import { fail } from '../lib/errors.js';
import { acquireSlot, releaseLock } from './locks.js';
import { spawnSupervised } from './process.js';

const COMPILE_OR_ENV_RE = /\b(SyntaxError|ReferenceError|Cannot find package|error TS\d+|Compilation failed|EACCES)\b/;
const ENV_SPAWN_RE = /\b(ERR_MODULE_NOT_FOUND|Cannot find module|ENOENT|EACCES)\b/;

function sha256(text) {
  return `sha256:${crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')}`;
}

function detectGreenfieldAllowlistedTest(worktreePath) {
  if (!worktreePath || !fs.existsSync(worktreePath)) return null;
  if (fs.existsSync(path.join(worktreePath, 'pom.xml'))) {
    if (process.platform === 'win32' && fs.existsSync(path.join(worktreePath, 'mvnw.cmd'))) return 'mvnw.cmd test';
    if (fs.existsSync(path.join(worktreePath, 'mvnw'))) return './mvnw test';
    return 'mvn test';
  }
  if (fs.existsSync(path.join(worktreePath, 'build.gradle')) || fs.existsSync(path.join(worktreePath, 'build.gradle.kts'))) {
    if (process.platform === 'win32' && fs.existsSync(path.join(worktreePath, 'gradlew.bat'))) return 'gradlew.bat test';
    if (fs.existsSync(path.join(worktreePath, 'gradlew'))) return './gradlew test';
    return 'gradle test';
  }
  if (fs.existsSync(path.join(worktreePath, 'go.mod'))) return 'go test ./...';
  if (fs.existsSync(path.join(worktreePath, 'Cargo.toml'))) return 'cargo test';
  if (
    fs.existsSync(path.join(worktreePath, 'pyproject.toml'))
    || fs.existsSync(path.join(worktreePath, 'pytest.ini'))
    || fs.existsSync(path.join(worktreePath, 'requirements.txt'))
  ) {
    return 'pytest';
  }
  const pkgPath = path.join(worktreePath, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg?.scripts?.test && !/no test specified/i.test(pkg.scripts.test)) {
        return 'npm test';
      }
    } catch { /* ignore invalid json */ }
  }
  const hasVitestConfig = ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.js', 'vitest.config.mjs']
    .some((f) => fs.existsSync(path.join(worktreePath, f)));
  const hasVitestBin = fs.existsSync(path.join(worktreePath, 'node_modules', '.bin', 'vitest'))
    || fs.existsSync(path.join(worktreePath, 'node_modules', '.bin', 'vitest.cmd'));
  if (hasVitestConfig || hasVitestBin) {
    return 'npx --no-install vitest run';
  }
  if (fs.existsSync(pkgPath)) {
    return 'node --test';
  }
  const hasTestDir = fs.existsSync(path.join(worktreePath, 'test')) || fs.existsSync(path.join(worktreePath, 'tests'));
  if (hasTestDir) {
    return 'node --test';
  }
  for (const wsRoot of ['packages', 'apps']) {
    const wsDir = path.join(worktreePath, wsRoot);
    if (!fs.existsSync(wsDir)) continue;
    try {
      for (const ent of fs.readdirSync(wsDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const sub = path.join(wsDir, ent.name);
        if (['vitest.config.ts', 'vitest.config.mts', 'vitest.config.js', 'vitest.config.mjs'].some((f) => fs.existsSync(path.join(sub, f)))) {
          return 'npx --no-install vitest run';
        }
        if (fs.existsSync(path.join(sub, 'package.json')) || fs.existsSync(path.join(sub, 'test')) || fs.existsSync(path.join(sub, 'tests'))) {
          return 'node --test';
        }
      }
    } catch { /* ignore */ }
  }
  return null;
}

/**
 * Resolve trusted test command strictly from `baseRef` (never from `--runner` or modified workspace config).
 * In greenfield repos where `baseRef` has no test runner configured yet, falls back to strictly
 * allowlisted stack commands detected in `worktreePath` (or `fallbackWorktreePath`).
 */
export function resolveTrustedTestCommand(repoRoot, { baseRef = 'HEAD', worktreePath = null, fallbackWorktreePath = null } = {}) {
  const pol = loadPolicyFromRef(repoRoot, baseRef);
  if (pol?.test?.runner && typeof pol.test.runner === 'string') {
    const cmd = pol.test.runner.trim();
    return { command: cmd, commandHash: sha256(cmd), source: `${baseRef}:${POLICY_REL}` };
  }

  const rawCfg = git(['show', `${baseRef}:openspec/config.yaml`], repoRoot, { allowFail: true });
  if (rawCfg) {
    try {
      const cfg = parseYaml(rawCfg) ?? {};
      const runner = cfg?.test?.runner || cfg?.testing?.runner || cfg?.test?.fullCommand || cfg?.testing?.fullCommand;
      if (runner && typeof runner === 'string') {
        const cmd = runner.trim();
        return { command: cmd, commandHash: sha256(cmd), source: `${baseRef}:openspec/config.yaml` };
      }
    } catch { /* ignore invalid yaml */ }
  }

  const rawPkg = git(['show', `${baseRef}:package.json`], repoRoot, { allowFail: true });
  if (rawPkg) {
    try {
      const pkg = JSON.parse(rawPkg);
      if (pkg?.scripts?.test && !/no test specified/i.test(pkg.scripts.test)) {
        const cmd = 'npm test';
        return { command: cmd, commandHash: sha256(cmd), source: `${baseRef}:package.json` };
      }
    } catch { /* ignore */ }
  }

  for (const candidateWt of [worktreePath, fallbackWorktreePath]) {
    if (!candidateWt) continue;
    const allowlisted = detectGreenfieldAllowlistedTest(candidateWt);
    if (allowlisted) {
      return { command: allowlisted, commandHash: sha256(allowlisted), source: 'greenfield:allowlisted' };
    }
  }

  fail(`No trusted test runner configured on baseRef '${baseRef}'`, {
    code: 'TRUSTED_TEST_CMD_MISSING',
    hint: `Set test.runner in ${POLICY_REL} or openspec/config.yaml on ${baseRef}.`,
  });
}

/**
 * Compute deterministic SHA-256 hash of all test files in `worktreePath`.
 */
export function computeTestFileTreeHash(worktreePath) {
  const tracked = (git(['ls-files'], worktreePath, { allowFail: true }) || '').split(/\r?\n/);
  const untracked = (git(['ls-files', '--others', '--exclude-standard'], worktreePath, { allowFail: true }) || '')
    .split(/\r?\n/)
    .filter((f) => f && !isIgnoredUntrackedArtifact(f));
  const all = [...new Set([...tracked, ...untracked])]
    .map((f) => f.trim().replace(/\\/g, '/'))
    .filter((f) => f && isTestFile(f))
    .sort();

  const h = crypto.createHash('sha256');
  for (const rel of all) {
    const full = path.join(worktreePath, rel);
    if (!fs.existsSync(full)) continue;
    h.update(rel, 'utf8');
    h.update('\0', 'utf8');
    h.update(fs.readFileSync(full));
    h.update('\0', 'utf8');
  }
  return `sha256:${h.digest('hex')}`;
}

/**
 * Parse structured test output (JSON, JUnit XML, or TAP) to distinguish
 * assertion failures (valid Red) from compile/environment errors.
 * Never overrides a structured pass using terminal text regexes.
 */
function aggregateReports(reports = []) {
  if (reports.length === 1) return reports[0];
  const passed = reports.every((r) => r.passed);
  const total = reports.reduce((sum, r) => sum + (Number(r.total) || 0), 0);
  const failures = reports.reduce((sum, r) => sum + (Number(r.failures) || 0), 0);
  const errors = reports.reduce((sum, r) => sum + (Number(r.errors) || 0), 0);
  let errorKind = null;
  if (!passed) {
    if (reports.some((r) => r.errorKind === 'compile_or_env')) errorKind = 'compile_or_env';
    else if (reports.some((r) => r.errorKind === 'assertion')) errorKind = 'assertion';
    else if (reports.some((r) => r.errorKind === 'missing_structured_report')) errorKind = 'missing_structured_report';
    else if (reports.some((r) => r.errorKind === 'unstructured_failure')) errorKind = 'unstructured_failure';
    else errorKind = reports.find((r) => r.errorKind)?.errorKind || null;
  }
  const isValidRed = !passed && failures > 0 && errors === 0;
  return {
    format: 'multi',
    passed,
    total,
    failures,
    errors,
    isValidRed,
    errorKind,
    reportDigest: sha256(JSON.stringify({
      format: 'multi',
      parts: reports.map((r) => r.reportDigest || null),
      passed,
      total,
      failures,
      errors,
    })),
  };
}

export function parseStructuredTestReport(stdout = '', stderr = '', exitCode = 0, { allowUnstructured = false } = {}) {
  const out = String(stdout ?? '');
  const err = String(stderr ?? '');

  // 1. JSON report
  const trimmed = out.trim();
  if (trimmed.startsWith('{')) {
    try {
      const data = JSON.parse(trimmed);
      const failures = Number(data.numFailedTests ?? data.failures ?? data.stats?.failures ?? 0);
      const errors = Number(data.errors ?? data.numRuntimeErrorTestSuites ?? 0);
      const total = Number(data.numTotalTests ?? data.tests ?? data.stats?.tests ?? failures);
      const passed = exitCode === 0 && failures === 0 && errors === 0;
      const isValidRed = !passed && failures > 0 && errors === 0;
      return {
        format: 'json',
        passed,
        total,
        failures,
        errors,
        isValidRed,
        errorKind: errors > 0 ? 'compile_or_env' : (failures > 0 ? 'assertion' : null),
        reportDigest: sha256(JSON.stringify({ format: 'json', total, failures, errors, passed })),
      };
    } catch { /* fall through */ }
  }

  // 2. JUnit XML report
  const suiteMatch = out.match(/<testsuite\b[^>]*>/i);
  if (suiteMatch) {
    const attr = (name) => {
      const m = suiteMatch[0].match(new RegExp(`\\b${name}=["'](\\d+)["']`, 'i'));
      return m ? Number(m[1]) : 0;
    };
    const total = attr('tests');
    const failures = attr('failures');
    const errors = attr('errors');
    const passed = exitCode === 0 && failures === 0 && errors === 0;
    const isValidRed = !passed && failures > 0 && errors === 0;
    return {
      format: 'junit',
      passed,
      total,
      failures,
      errors,
      isValidRed,
      errorKind: errors > 0 ? 'compile_or_env' : (failures > 0 ? 'assertion' : null),
      reportDigest: sha256(JSON.stringify({ format: 'junit', total, failures, errors, passed })),
    };
  }

  // 3. TAP report (including Node --test TAP output)
  const tapLines = out.split(/\r?\n/);
  const okCount = tapLines.filter((l) => /^ok \d+/.test(l)).length;
  const notOkCount = tapLines.filter((l) => /^not ok \d+/.test(l)).length;
  if (/^TAP version \d+/m.test(out) || okCount + notOkCount > 0) {
    const total = okCount + notOkCount;
    const passed = exitCode === 0 && notOkCount === 0;
    let errors = 0;
    if (!passed) {
      const tapCompileLine = tapLines.some(
        (l) => !/^(?:ok|not ok) \d+/.test(l) && COMPILE_OR_ENV_RE.test(l)
      );
      if (notOkCount === 0 || tapCompileLine || COMPILE_OR_ENV_RE.test(err)) {
        errors = 1;
      }
    }
    const failures = errors > 0 ? 0 : notOkCount;
    const isValidRed = !passed && failures > 0 && errors === 0;
    return {
      format: 'tap',
      passed,
      total,
      failures,
      errors,
      isValidRed,
      errorKind: passed ? null : (errors > 0 ? 'compile_or_env' : (failures > 0 ? 'assertion' : 'unstructured_failure')),
      reportDigest: sha256(JSON.stringify({ format: 'tap', total, failures, errors, passed })),
    };
  }

  // 4. Node --test spec reporter (Node 20+/24+ default when stdout is piped)
  const specTests = out.match(/^ℹ tests (\d+)/m);
  const specFail = out.match(/^ℹ fail (\d+)/m);
  if (specTests && specFail) {
    const total = Number(specTests[1]);
    const rawFailures = Number(specFail[1]);
    const passed = exitCode === 0 && rawFailures === 0;
    let errors = 0;
    if (!passed) {
      const nonTitleLines = out
        .split(/\r?\n/)
        .filter((l) => !/^\s*[✔✖ℹ]/.test(l))
        .join('\n');
      if (rawFailures === 0 || COMPILE_OR_ENV_RE.test(`${nonTitleLines}\n${err}`)) {
        errors = 1;
      }
    }
    const failures = errors > 0 ? 0 : rawFailures;
    const isValidRed = !passed && failures > 0 && errors === 0;
    return {
      format: 'node-spec',
      passed,
      total,
      failures,
      errors,
      isValidRed,
      errorKind: passed ? null : (errors > 0 ? 'compile_or_env' : (failures > 0 ? 'assertion' : 'unstructured_failure')),
      reportDigest: sha256(JSON.stringify({ format: 'node-spec', total, failures, errors, passed })),
    };
  }

  // Unstructured output: reject missing structured report unless policy explicitly allows exit-code-only
  const combinedText = `${out}\n${err}`;
  const isMissingTargetImport = /(?:ERR_MODULE_NOT_FOUND|Cannot find module|Failed to resolve import|Failed to load url|does not provide an export named|TS2307|TS2305|TS2724)/i.test(combinedText);
  const hasHardSyntaxOrPermErr = /\b(?:SyntaxError|EACCES)\b/.test(combinedText) || /\bspawn\b.*\bENOENT\b/i.test(combinedText);
  const hasCompileOrEnvErr = (COMPILE_OR_ENV_RE.test(combinedText) || ENV_SPAWN_RE.test(combinedText))
    && !(allowUnstructured && exitCode !== 0 && isMissingTargetImport && !hasHardSyntaxOrPermErr);
  const passed = Boolean(allowUnstructured && exitCode === 0 && !hasCompileOrEnvErr);
  const isUnstructuredAssertionRed = Boolean(
    allowUnstructured && exitCode !== 0 && !hasCompileOrEnvErr
    && (isMissingTargetImport || /(?:AssertionError|FAIL(?:ED)?\b|BUILD FAILED|expected\b.*\bto\b|Failures:\s*[1-9]|\d+\s+failed)/i.test(combinedText))
  );
  return {
    format: 'unstructured',
    passed,
    total: 0,
    failures: passed ? 0 : 1,
    errors: passed ? 0 : (isUnstructuredAssertionRed ? 0 : 1),
    isValidRed: isUnstructuredAssertionRed,
    errorKind: passed ? null : (hasCompileOrEnvErr ? 'compile_or_env' : (isUnstructuredAssertionRed ? 'assertion' : 'missing_structured_report')),
    reportDigest: sha256(JSON.stringify({ format: 'unstructured', exitCode, passed })),
  };
}

const IGNORED_UNTRACKED_DIR_NAMES = new Set([
  'node_modules',
  '.pnpm-store',
  '.npm',
  '.yarn',
  '.venv',
  'venv',
  '.gradle',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.turbo',
  '.next',
  '.nuxt',
  '.vite',
  '.vitest',
  '.jest-cache',
  '.parcel-cache',
  '.svelte-kit',
  '.cache',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  'playwright-report',
  'test-results',
  'tmp',
  'temp',
]);

const IGNORED_UNTRACKED_DIRS_RE = /(?:^|\/)(?:node_modules|\.pnpm-store|\.npm|\.yarn|\.venv|venv|\.gradle|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.turbo|\.next|\.nuxt|\.vite|\.vitest|\.jest-cache|\.parcel-cache|\.svelte-kit|\.cache|dist|build|out|target|coverage|playwright-report|test-results|tmp|temp)(?:\/|$)/;
const IGNORED_UNTRACKED_FILE_RE = /(?:(?:\.tsbuildinfo|\.eslintcache|\.log|\.DS_Store|Thumbs\.db)|(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb))$/i;

export function isIgnoredUntrackedArtifact(relPath) {
  const norm = String(relPath || '').trim().replace(/\\/g, '/').replace(/^"(.*)"$/, '$1');
  if (!norm) return false;
  if (IGNORED_UNTRACKED_DIRS_RE.test(norm) || IGNORED_UNTRACKED_FILE_RE.test(norm)) return true;
  // Semantic allowlist: only untracked source or test files count as dirty/scope-relevant;
  // arbitrary tool caches, lockfiles, reports, and temp files never false-block tasks.
  return !(isSourceFile(norm) || isTestFile(norm));
}

function hasNonIgnoredFilesInDir(absDir, relPrefix, outDirty) {
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (IGNORED_UNTRACKED_DIR_NAMES.has(ent.name)) continue;
    const rel = `${relPrefix}/${ent.name}`;
    if (ent.isDirectory()) {
      hasNonIgnoredFilesInDir(path.join(absDir, ent.name), rel, outDirty);
    } else if (!isIgnoredUntrackedArtifact(rel)) {
      outDirty.push(rel);
    }
  }
}

/**
 * Return non-ignored dirty paths from `git status --porcelain`.
 * Tracked/staged changes are always flagged; untracked files are flagged only when
 * they are source or test files outside dependency/build/cache directories.
 */
export function getDirtyWorktreePaths(worktreePath, { ignorePrefixes = [] } = {}) {
  const raw = git(['status', '--porcelain'], worktreePath, { allowFail: true }) ?? '';
  const dirty = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    // git() trims stdout, so the first line's leading status space may be stripped (e.g. "M path" instead of " M path")
    const m = line.match(/^([ MARCUD?!]{1,2})\s+(.*)$/);
    const code = m ? m[1].trim() : line.slice(0, 2).trim();
    const filePath = (m ? m[2] : line.slice(3)).trim().replace(/^"(.*)"$/, '$1').replace(/\\/g, '/');
    if (ignorePrefixes.some((p) => filePath === p.replace(/\/$/, '') || filePath.startsWith(p))) {
      continue;
    }
    if (code === '??') {
      if (IGNORED_UNTRACKED_DIRS_RE.test(filePath)) continue;
      if (filePath.endsWith('/')) {
        const cleanRel = filePath.replace(/\/+$/, '');
        hasNonIgnoredFilesInDir(path.join(worktreePath, cleanRel), cleanRel, dirty);
        continue;
      }
      if (isIgnoredUntrackedArtifact(filePath)) continue;
    }
    dirty.push(filePath || line.trim());
  }
  return dirty;
}

export function isWorktreeClean(worktreePath, opts = {}) {
  return getDirtyWorktreePaths(worktreePath, opts).length === 0;
}

/**
 * Execute the trusted test command inside `worktreePath` under the cross-process `test` semaphore.
 */
export async function runTrustedTestInWorktree({
  repoRoot,
  worktreePath,
  fallbackWorktreePath = null,
  baseRef = 'HEAD',
  taskId = 'integration',
  runId = 'run',
  lockDir = null,
  testSlotCapacity = 1,
  timeoutMs = 120000,
  signal = null,
  commandOverride = null,
  allowUnstructured = null,
  requireClean = false,
  ignorePrefixes = [],
  steps = null,
}) {
  if (requireClean && !isWorktreeClean(worktreePath, { ignorePrefixes })) {
    fail(`Worktree '${worktreePath}' has uncommitted or untracked changes; trusted test must run on a clean committed tree`, {
      code: 'DIRTY_WORKTREE',
    });
  }

  const pol = loadPolicyFromRef(repoRoot, baseRef);
  const planSteps = Array.isArray(steps) && steps.length > 0 ? steps : null;
  const resolved = planSteps
    ? {
        command: planSteps.map((s) => String(s.command || '')).join(' && '),
        commandHash: planSteps.length === 1
          ? sha256(String(planSteps[0].command || ''))
          : sha256(JSON.stringify(planSteps.map((s) => ({ command: String(s.command || ''), cwd: String(s.cwd || '').replace(/\\/g, '/') })))),
        source: planSteps[0]?.source || 'test-plan',
      }
    : (commandOverride
        ? { command: commandOverride, commandHash: sha256(commandOverride), source: 'trusted-override' }
        : resolveTrustedTestCommand(repoRoot, { baseRef, worktreePath, fallbackWorktreePath }));
  const effectiveAllowUnstructured = allowUnstructured ?? (Boolean(pol?.test?.allow_unstructured) || resolved.source === 'greenfield:allowlisted');

  const testSlot = await acquireSlot(repoRoot, 'test', {
    capacity: testSlotCapacity,
    runId,
    lockDir,
    signal,
  });

  try {
    if (planSteps) {
      const root = path.resolve(worktreePath);
      const stepResults = [];
      for (const step of planSteps) {
        const stepCwd = step.cwd ? path.resolve(root, step.cwd) : root;
        const relCwd = path.relative(root, stepCwd);
        if (relCwd.startsWith('..') || path.isAbsolute(relCwd)) {
          fail(`Test plan step cwd escapes worktree: ${step.cwd}`, { code: 'INVALID_TEST_PLAN' });
        }
        const res = await spawnSupervised(step.command, {
          cwd: stepCwd,
          env: { ASDLC_TASK_ID: taskId, NODE_TEST_CONTEXT: undefined, CI: 'true' },
          timeoutMs,
          signal,
        });
        const report = parseStructuredTestReport(res.stdout, res.stderr, res.exitCode, { allowUnstructured: effectiveAllowUnstructured });
        stepResults.push({
          command: step.command,
          cwd: relCwd ? relCwd.replace(/\\/g, '/') : '',
          workspace: step.workspace || null,
          exitCode: res.exitCode,
          timedOut: res.timedOut,
          stdout: res.stdout,
          stderr: res.stderr,
          report,
        });
      }
      const reports = stepResults.map((s) => s.report);
      const report = aggregateReports(reports);
      const testFileTreeHash = computeTestFileTreeHash(worktreePath);
      return {
        command: resolved.command,
        commandHash: resolved.commandHash,
        source: resolved.source,
        testFileTreeHash,
        exitCode: report.passed ? 0 : (stepResults.find((s) => s.exitCode !== 0)?.exitCode || 1),
        timedOut: stepResults.some((s) => s.timedOut),
        stdout: stepResults.map((s) => s.stdout || '').join('\n'),
        stderr: stepResults.map((s) => s.stderr || '').join('\n'),
        report,
        stepResults,
      };
    }

    const res = await spawnSupervised(resolved.command, {
      cwd: worktreePath,
      env: { ASDLC_TASK_ID: taskId, NODE_TEST_CONTEXT: undefined, CI: 'true' },
      timeoutMs,
      signal,
    });
    const report = parseStructuredTestReport(res.stdout, res.stderr, res.exitCode, { allowUnstructured: effectiveAllowUnstructured });
    const testFileTreeHash = computeTestFileTreeHash(worktreePath);
    return {
      command: resolved.command,
      commandHash: resolved.commandHash,
      source: resolved.source,
      testFileTreeHash,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      stdout: res.stdout,
      stderr: res.stderr,
      report,
    };
  } finally {
    releaseLock(testSlot);
  }
}

/**
 * Structural Red -> Green boundary guard: Green commits must NOT modify any test files.
 */
export function checkGreenNoTestEdits(worktreePath, redCommit) {
  if (!redCommit) return { ok: true, modifiedTests: [] };
  const committed = git(['diff', '--name-only', redCommit, 'HEAD'], worktreePath, { allowFail: true }) || '';
  const unstaged = git(['diff', '--name-only'], worktreePath, { allowFail: true }) || '';
  const untracked = (git(['ls-files', '--others', '--exclude-standard'], worktreePath, { allowFail: true }) || '')
    .split(/\r?\n/)
    .filter((f) => f && !isIgnoredUntrackedArtifact(f))
    .join('\n');

  const changed = new Set();
  for (const block of [committed, unstaged, untracked]) {
    for (const line of block.split(/\r?\n/)) {
      const f = line.trim().replace(/\\/g, '/');
      if (f) changed.add(f);
    }
  }

  const modifiedTests = [...changed].filter((f) => isTestFile(f));
  return {
    ok: modifiedTests.length === 0,
    modifiedTests,
  };
}
