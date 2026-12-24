import path from 'node:path';
import { exists, readText, walkFiles } from '../lib/fs.js';
import { changeDir, openspecDir } from '../lib/paths.js';
import { requireRepo, toChangeSlug } from '../lib/cliutil.js';
import { runShell } from '../lib/exec.js';
import { fail } from '../lib/errors.js';
import { log, dim, bold, cyan, green, red } from '../lib/log.js';
import { withIntegrationWorktree } from './apply/metadata-sync.js';
import { readYaml } from '../lib/yaml.js';
import { parseSpecAcceptanceCriteria } from '../lib/tasks-gen.js';

export { parseSpecAcceptanceCriteria };

function quoteShellArg(p) {
  return process.platform === 'win32' || /\s/.test(p) ? `"${p}"` : p;
}

function nearestWorkspacePackage(repoRoot, absFile) {
  let dir = path.dirname(absFile);
  while (true) {
    const rel = path.relative(repoRoot, dir);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
    if (dir !== repoRoot) {
      const pkgPath = path.join(dir, 'package.json');
      if (exists(pkgPath)) {
        try {
          const pkg = JSON.parse(readText(pkgPath).replace(/^\uFEFF/, ''));
          if (pkg?.scripts?.test || pkg?.devDependencies?.['@playwright/test']) {
            return { dir, pkg };
          }
        } catch { /* ignore invalid package.json */ }
      }
    }
    if (dir === repoRoot) return null;
    dir = path.dirname(dir);
  }
}

function hasPlaywrightConfig(dir) {
  return ['playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs', 'playwright.config.cjs']
    .some((f) => exists(path.join(dir, f)));
}

/**
 * Resolve workspace-scoped test commands for monorepos. Running hoisted Vitest from
 * the repo root skips workspace config (jsdom/setupFiles) and can discover stale
 * `.asdlc/worktrees` copies; executing from each package directory with its own
 * runner keeps config and path filters isolated.
 */
export function resolveWorkspaceTestCommands(repoRoot, uniqueTestPaths = []) {
  if (!Array.isArray(uniqueTestPaths) || uniqueTestPaths.length === 0) return null;
  const rootPkgPath = path.join(repoRoot, 'package.json');
  if (!exists(rootPkgPath)) return null;
  let rootPkg;
  try {
    rootPkg = JSON.parse(readText(rootPkgPath).replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  if (!rootPkg?.workspaces) return null;

  const groups = new Map();
  for (const relPath of uniqueTestPaths) {
    const abs = path.resolve(repoRoot, relPath);
    const ws = nearestWorkspacePackage(repoRoot, abs);
    if (!ws) return null;
    const workspace = path.relative(repoRoot, ws.dir).replace(/\\/g, '/');
    const relTest = path.relative(ws.dir, abs).replace(/\\/g, '/');
    const isPlaywright = /^(?:e2e|tests?\/e2e)\//i.test(relTest)
      && /\.(?:spec|test)\.[cm]?[jt]sx?$/i.test(relTest)
      && (hasPlaywrightConfig(ws.dir) || Boolean(ws.pkg?.devDependencies?.['@playwright/test']));
    const kind = isPlaywright ? 'playwright' : 'package-test';
    const key = `${workspace}\0${kind}`;
    if (!groups.has(key)) {
      groups.set(key, {
        workspace,
        cwd: ws.dir,
        kind,
        pkg: ws.pkg,
        tests: [],
      });
    }
    groups.get(key).tests.push(relTest);
  }

  return [...groups.values()].map((g) => {
    const quoted = g.tests.map(quoteShellArg).join(' ');
    if (g.kind === 'playwright') {
      return {
        workspace: g.workspace,
        cwd: g.cwd,
        kind: g.kind,
        tests: g.tests,
        command: `npx --no-install playwright test ${quoted}`,
      };
    }
    return {
      workspace: g.workspace,
      cwd: g.cwd,
      kind: g.kind,
      tests: g.tests,
      command: `npm test -- ${quoted}`,
    };
  });
}

export function runTests(changeId, opts = {}) {
  if (!opts.inPlace && !opts._inIntegrationWt) {
    const preRoot = requireRepo(opts);
    const preSlug = toChangeSlug(changeId);
    return withIntegrationWorktree(
      { repoRoot: preRoot, slug: preSlug, label: 'test', quiet: Boolean(opts.quiet), json: Boolean(opts.json) },
      (wtRoot) => runTests(changeId, { ...opts, repoRoot: wtRoot, _inIntegrationWt: true }),
    );
  }
  const repoRoot = requireRepo(opts);
  const slug = toChangeSlug(changeId);
  const cdir = changeDir(repoRoot, slug);

  if (!exists(cdir)) {
    fail(`change '${slug}' not found`, { hint: 'check the change id or run `asdlc status`' });
  }

  const specsDir = path.join(cdir, 'specs');
  if (!exists(specsDir)) {
    fail(`no specs directory found for change '${slug}'`);
  }

  const specFiles = walkFiles(specsDir).filter((f) => f.endsWith('spec.md'));
  if (specFiles.length === 0) {
    fail(`no spec.md files found under specs/ for change '${slug}'`);
  }

  const allAcs = [];
  for (const relFile of specFiles) {
    const fullPath = path.join(specsDir, relFile);
    const content = readText(fullPath);
    const acs = parseSpecAcceptanceCriteria(content);
    for (const ac of acs) {
      allAcs.push({ ...ac, specFile: relFile });
    }
  }

  if (allAcs.length === 0) {
    fail(`no acceptance criteria (AC<n>) found in specs for change '${slug}'`, {
      hint: 'add acceptance criteria with test mappings: - [ ] AC1: ... (test: path/to/test)',
    });
  }

  const missingMappings = allAcs.filter((ac) => !ac.testPath);
  if (missingMappings.length > 0) {
    fail(`${missingMappings.length} acceptance criteria lack (test: <path>) mappings:\n` +
      missingMappings.map((ac) => `  - ${ac.id}: ${ac.text}`).join('\n'));
  }

  const uniqueTestPaths = [...new Set(allAcs.map((ac) => ac.testPath))];
  const missingFiles = uniqueTestPaths.filter((tp) => !exists(path.resolve(repoRoot, tp)));
  if (missingFiles.length > 0) {
    fail(`mapped test file(s) do not exist:\n` + missingFiles.map((f) => `  - ${f}`).join('\n'), {
      hint: 'create test stubs or update (test: <path>) in specs',
    });
  }

  if (!opts.json && !opts.silent && !opts.quiet) {
    log.info(`${cyan('▸')} ${bold('[Test]')} ${slug} ${dim(`· ${allAcs.length} ACs across ${uniqueTestPaths.length} file(s)`)}`);
    if (opts.verbose) {
      for (const ac of allAcs) {
        log.info(dim(`  • [${ac.id}] ${ac.text} -> ${ac.testPath}`));
      }
    }
  }

  const configuredRunner = (() => {
    const testCfg = path.join(openspecDir(repoRoot), 'config.yaml');
    if (!exists(testCfg)) return null;
    try {
      const parsed = readYaml(testCfg);
      return parsed?.test?.runner || parsed?.testing?.runner || null;
    } catch {
      return null;
    }
  })();

  const workspaceCommands = (!opts.runner && !configuredRunner)
    ? resolveWorkspaceTestCommands(repoRoot, uniqueTestPaths)
    : null;
  const steps = workspaceCommands
    ? workspaceCommands.map((c) => ({
        command: c.command,
        cwd: c.cwd,
        workspace: c.workspace,
        kind: c.kind,
        testCount: c.tests?.length ?? 0,
      }))
    : [{ command: opts.runner ?? configuredRunner ?? detectTestRunner(repoRoot, uniqueTestPaths), cwd: repoRoot, workspace: null, kind: 'runner', testCount: uniqueTestPaths.length }];
  const runnerCmd = steps.map((s) => s.command).join(' && ');

  const startMs = Date.now();
  let combinedStdout = '';
  let combinedStderr = '';
  let combinedStatus = 0;
  let failedStep = null;
  for (const step of steps) {
    const stepStarted = Date.now();
    if (!opts.json && !opts.silent && opts.verbose) {
      log.info(dim(`  ▸ ${step.workspace ? `${step.workspace} · ` : ''}${step.command}`));
    }
    const stepRes = runShell(step.command, step.cwd, {
      env: { NODE_TEST_CONTEXT: undefined, CI: 'true' },
      stdio: 'pipe',
    });
    combinedStdout += stepRes.stdout || '';
    combinedStderr += stepRes.stderr || '';
    const stepPassed = stepRes.status === 0;
    if (!opts.json && !opts.silent && !opts.quiet && step.workspace) {
      const label = step.kind === 'playwright' ? `${step.workspace} (e2e)` : step.workspace;
      const meta = `${step.testCount} file(s) · ${((Date.now() - stepStarted) / 1000).toFixed(1)}s`;
      if (stepPassed) {
        log.info(`  ${green('✓')} ${label} ${dim(`· ${meta}`)}`);
      } else {
        log.info(`  ${red('×')} ${label} ${dim(`· ${meta}`)} ${red('failed')}`);
      }
    }
    if (!stepPassed) {
      combinedStatus = stepRes.status || 1;
      failedStep = step;
      break;
    }
  }
  const res = { status: combinedStatus, stdout: combinedStdout, stderr: combinedStderr };
  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(1);
  const passed = res.status === 0;

  if (opts.silent) {
    if (opts.captureOutput && typeof opts.captureOutput === 'object') {
      opts.captureOutput.stdout = res.stdout;
      opts.captureOutput.stderr = res.stderr;
      opts.captureOutput.status = res.status;
    }
    return passed ? 0 : 1;
  }

  if (opts.json) {
    const output = {
      changeId: slug,
      pass: passed,
      status: passed ? 'pass' : 'fail',
      runner: runnerCmd,
      acCount: allAcs.length,
      testFiles: uniqueTestPaths,
      acs: allAcs,
      stdout: res.stdout,
      stderr: res.stderr,
    };
    process.stdout.write(JSON.stringify(output, null, 2) + '\n');
  } else {
    if (!passed || opts.verbose) {
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
    }

    if (passed) {
      log.ok(`all acceptance tests passed (${allAcs.length} ACs, ${uniqueTestPaths.length} files, ${elapsedSec}s)`);
    } else {
      const where = failedStep?.workspace
        ? ` at ${failedStep.kind === 'playwright' ? `${failedStep.workspace} (e2e)` : failedStep.workspace}`
        : '';
      log.error(`acceptance test run failed${where} (exit code ${res.status})${opts.quiet ? '' : ` · ${elapsedSec}s`}`);
      if (!opts.quiet) {
        log.hint(`next: run \`asdlc apply ${slug}\` to fix failing tests, or \`asdlc status ${slug}\` for details`);
      }
    }
  }

  return passed ? 0 : 1;
}

export function detectTestRunner(repoRoot, uniqueTestPaths = []) {
  const quotePath = (p) => (process.platform === 'win32' || /\s/.test(p) ? `"${p}"` : p);
  const quotedPaths = uniqueTestPaths.map(quotePath).join(' ');

  const allGo = uniqueTestPaths.length > 0 && uniqueTestPaths.every((p) => p.endsWith('.go'));
  const allPy = uniqueTestPaths.length > 0 && uniqueTestPaths.every((p) => p.endsWith('.py'));
  const allRs = uniqueTestPaths.length > 0 && uniqueTestPaths.every((p) => p.endsWith('.rs'));
  const allJvm = uniqueTestPaths.length > 0 && uniqueTestPaths.every((p) => /\.(java|kt|scala)$/i.test(p));

  if (allGo) {
    const goPkgs = [...new Set(uniqueTestPaths.map((p) => {
      const dir = path.dirname(p).replace(/\\/g, '/');
      return dir === '.' ? '.' : `./${dir}`;
    }))];
    return `go test ${goPkgs.join(' ')}`;
  }

  if (allPy) {
    return `pytest ${quotedPaths}`;
  }

  if (allRs) {
    return 'cargo test';
  }

  if (allJvm) {
    const classNames = [...new Set(uniqueTestPaths.map((p) => path.basename(p).replace(/\.(java|kt|scala)$/i, '')))];
    const hasGradle = exists(path.join(repoRoot, 'build.gradle'))
      || exists(path.join(repoRoot, 'build.gradle.kts'))
      || exists(path.join(repoRoot, 'gradlew'));
    if (hasGradle) {
      const gradleBin = exists(path.join(repoRoot, 'gradlew'))
        ? (process.platform === 'win32' && exists(path.join(repoRoot, 'gradlew.bat')) ? 'gradlew.bat' : './gradlew')
        : 'gradle';
      const testsArgs = classNames.map((c) => `--tests ${c}`).join(' ');
      return `${gradleBin} test ${testsArgs}`.trim();
    }
    const mvnBin = exists(path.join(repoRoot, 'mvnw'))
      ? (process.platform === 'win32' && exists(path.join(repoRoot, 'mvnw.cmd')) ? 'mvnw.cmd' : './mvnw')
      : 'mvn';
    return classNames.length > 0
      ? `${mvnBin} test -Dtest=${classNames.join(',')}`
      : `${mvnBin} test`;
  }

  // JS / TS ecosystem inspection via package.json & config files
  const pkgPath = path.join(repoRoot, 'package.json');
  let pkg = {};
  if (exists(pkgPath)) {
    try { pkg = JSON.parse(readText(pkgPath)); } catch { pkg = {}; }
  }
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  const testScript = String(pkg.scripts?.test || '');

  const hasWorkspaceVitest = ['packages', 'apps'].some((wsRoot) => {
    const wsDir = path.join(repoRoot, wsRoot);
    if (!exists(wsDir)) return false;
    try {
      return fs.readdirSync(wsDir, { withFileTypes: true }).some((ent) => {
        if (!ent.isDirectory()) return false;
        const sub = path.join(wsDir, ent.name);
        return ['vitest.config.ts', 'vitest.config.js', 'vitest.config.mts', 'vitest.config.mjs']
          .some((f) => exists(path.join(sub, f)));
      });
    } catch { return false; }
  });

  const hasVitest = Boolean(
    deps.vitest ||
    /\bvitest\b/.test(testScript) ||
    ['vitest.config.ts', 'vitest.config.js', 'vitest.config.mts', 'vitest.config.mjs'].some((f) => exists(path.join(repoRoot, f))) ||
    exists(path.join(repoRoot, 'node_modules', '.bin', 'vitest')) ||
    exists(path.join(repoRoot, 'node_modules', '.bin', 'vitest.cmd')) ||
    hasWorkspaceVitest
  );
  if (hasVitest) {
    return `npx --no-install vitest run ${quotedPaths}`;
  }

  const hasJest = Boolean(
    deps.jest ||
    /\bjest\b/.test(testScript) ||
    ['jest.config.ts', 'jest.config.js', 'jest.config.cjs', 'jest.config.mjs'].some((f) => exists(path.join(repoRoot, f)))
  );
  if (hasJest) {
    return `npx jest ${quotedPaths}`;
  }

  const hasTsFiles = uniqueTestPaths.some((p) => /\.(ts|tsx|mts|cts)$/i.test(p));
  if (hasTsFiles) {
    if (deps.tsx || /\btsx\b/.test(testScript)) {
      return `npx tsx --test ${quotedPaths}`;
    }
    return `node --experimental-strip-types --test ${quotedPaths}`;
  }

  return `node --test ${quotedPaths}`;
}

export function register(program) {
  program
    .command('test <changeId>')
    .description('run acceptance tests mapped from change specs (TDD & CI gate)')
    .option('--json', 'output structured JSON report for CI consumption')
    .option('--verbose', 'print AC mappings, raw runner commands, and runner output even on pass')
    .option('--quiet', 'only show failures and the final test summary')
    .option('--runner <command>', 'custom test runner command')
    .option('--repo-root <path>')
    .action((changeId, opts) => {
      process.exitCode = runTests(changeId, opts);
    });
}
