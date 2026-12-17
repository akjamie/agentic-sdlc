import path from 'node:path';
import { exists, readText, walkFiles } from '../lib/fs.js';
import { changeDir, openspecDir } from '../lib/paths.js';
import { requireRepo, toChangeSlug } from '../lib/cliutil.js';
import { runShell } from '../lib/exec.js';
import { fail } from '../lib/errors.js';
import { log } from '../lib/log.js';
import { readYaml } from '../lib/yaml.js';
import { parseSpecAcceptanceCriteria } from '../lib/tasks-gen.js';

export { parseSpecAcceptanceCriteria };

export function runTests(changeId, opts = {}) {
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

  if (!opts.json && !opts.silent) {
    log.step(`running acceptance tests for ${slug} (${allAcs.length} ACs across ${uniqueTestPaths.length} file(s))...`);
    if (opts.verbose) {
      for (const ac of allAcs) {
        log.info(`  • [${ac.id}] ${ac.text} -> ${ac.testPath}`);
      }
      log.info('');
    }
  }

  const testCfg = path.join(openspecDir(repoRoot), 'config.yaml');
  let configuredRunner = null;
  if (exists(testCfg)) {
    try {
      const parsed = readYaml(testCfg);
      configuredRunner = parsed?.test?.runner || parsed?.testing?.runner || null;
    } catch { /* ignore config parse error */ }
  }

  const runnerCmd = opts.runner ?? configuredRunner ?? detectTestRunner(repoRoot, uniqueTestPaths);

  const startMs = Date.now();
  const res = runShell(runnerCmd, repoRoot, {
    env: { NODE_TEST_CONTEXT: undefined, CI: 'true' },
    stdio: 'pipe',
  });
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
      log.error(`acceptance test run failed (exit code ${res.status})`);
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
    .option('--verbose', 'print full AC mappings and raw runner output even on pass')
    .option('--runner <command>', 'custom test runner command')
    .option('--repo-root <path>')
    .action((changeId, opts) => {
      process.exitCode = runTests(changeId, opts);
    });
}
