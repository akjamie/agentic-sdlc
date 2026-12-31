import path from 'node:path';
import { exists, readText, writeText } from '../lib/fs.js';
import { openspecDir, resolveRepoRoot } from '../lib/paths.js';
import { openspecVersion, OPENSPEC_PINNED, findOpenspec } from '../lib/openspec.js';
import { graphifyAvailable, graphStatus, GITIGNORE_LINE, ensureGraphify } from '../lib/graphify.js';
import { checkSchema, builtinSchemaVersion, localOverride, installSchema } from '../lib/schema.js';
import { refreshAgents, hasCurrentRouting } from '../lib/agents.js';
import { readYaml } from '../lib/yaml.js';
import { git } from '../lib/git.js';
import { log, dim } from '../lib/log.js';
import { detectTools, checkToolHealth, installSkills, installCommands } from '../lib/tools.js';
import { resolveHarnessConfig } from '../lib/config.js';
import { probeHarnessSync, probeHarnessRoundTrip } from '../run/harness.js';
import { jsonOut, toChangeSlug } from '../lib/cliutil.js';
import { validateChangeContracts, repairChangeState } from '../lib/contracts.js';
import { checkHarnessDrift } from '../lib/harness-lock.js';

// Environment + setup health. Exit non-zero only on a critical failure
// (no OpenSpec project, or the managed schema is not installed / is overridden).
export function doctor(opts = {}) {
  const isGlobal = Boolean(opts.global);
  const repoRoot = opts.global ? null : resolveRepoRoot(opts);
  const hasProject = repoRoot ? exists(openspecDir(repoRoot)) : false;
  const isRepo = repoRoot ? exists(path.join(repoRoot, '.git')) : false;

  const rows = [];
  const add = (name, status, detail) => rows.push({ name, status, detail });

  // 1) Environment & Toolchain checks (run in all modes)
  const nodeOk = /^v?\d+\./.test(process.version) && compare(process.versions.node, '20.19.0') >= 0;
  add('node >= 20.19', nodeOk ? 'pass' : 'fail', process.version);

  const checkCwd = repoRoot || process.cwd();
  const osV = openNav(checkCwd);
  add('OpenSpec CLI', findOpenspec(checkCwd) ? (osV === OPENSPEC_PINNED ? 'pass' : 'warn') : 'fail',
    osV ? `${osV}${osV === OPENSPEC_PINNED ? '' : ` (pinned ${OPENSPEC_PINNED})`}` : 'not found (run `npm install -g @fission-ai/openspec`)');

  add('Graphify', graphifyAvailable() ? 'pass' : 'warn', graphifyAvailable() ? 'installed' : 'not found (install via uv tool install graphifyy or pip)');

  const schemaCheck = checkSchema(repoRoot || process.cwd(), { stateless: true });
  add('managed schema', schemaCheck.ok ? 'pass' : 'fail',
    schemaCheck.ok ? `v${schemaCheck.installed || builtinSchemaVersion()} (stateless bundled)` : schemaCheck.reason);

  try {
    const hCfg = resolveHarnessConfig({ repoRoot });
    const probe = probeHarnessSync(hCfg.harness);
    const label = hCfg.harnessExplicit
      ? `runner harness (${hCfg.harness})`
      : `runner harness (${hCfg.harness}, default)`;
    if (probe.ok) {
      add(label, 'pass', probe.version);
    } else {
      add(label, hCfg.harnessExplicit ? 'fail' : 'warn', probe.error);
    }
    if (hCfg.reviewHarness && hCfg.reviewHarness !== hCfg.harness) {
      const revProbe = probeHarnessSync(hCfg.reviewHarness);
      add(`review harness (${hCfg.reviewHarness})`, revProbe.ok ? 'pass' : 'fail', revProbe.ok ? revProbe.version : revProbe.error);
    }
  } catch (err) {
    add('runner harness', 'fail', err.message);
  }

  let gi = null;
  let ignored = false;
  let staleHooksPath = false;
  let hasRouting = false;
  let detectedTools = [];

  // If in global mode or not in an actual git repository workspace, check global skills and skip repo-specific checks
  if (isGlobal || !isRepo) {
    const globalSkills = path.join(process.env.HOME || process.env.USERPROFILE || '', '.agents', 'skills');
    const hasGlobalSkills = exists(globalSkills);
    add('global skills (~/.agents)', hasGlobalSkills ? 'pass' : 'warn', hasGlobalSkills ? 'installed' : 'run `asdlc skills install --global`');
  } else {
    // 2) Repository Workspace Checks (only when inside an actual repo)
    add('OpenSpec project', hasProject ? 'pass' : 'fail', hasProject ? openspecDir(repoRoot) : 'run `asdlc init`');

    const override = localOverride(repoRoot);
    add('schema override', override.tracked ? 'fail' : 'pass',
      override.tracked ? `${override.path} COMMITTED (forbidden)` : 'none');

    const cfgPath = path.join(openspecDir(repoRoot), 'config.yaml');
    let cfgSchema = null;
    if (exists(cfgPath)) { try { cfgSchema = (readYaml(cfgPath) ?? {}).schema ?? null; } catch { /* ignore */ } }
    add('repo config schema', cfgSchema === 'agentic-repo-change' ? 'pass' : 'warn', cfgSchema ?? 'unset');

    try {
      const hooksPath = (git(['config', '--get', 'core.hooksPath'], repoRoot, { allowFail: true }) ?? '').trim();
      if (hooksPath === '.githooks' && !exists(path.join(repoRoot, '.githooks'))) {
        staleHooksPath = true;
        add('git hooks hygiene', 'warn', 'stale core.hooksPath=.githooks (run `asdlc doctor --fix` to unset)');
      }
    } catch { /* ignore */ }

    const agents = path.join(repoRoot, 'AGENTS.md');
    const agentsText = exists(agents) ? readText(agents) : '';
    hasRouting = hasCurrentRouting(agentsText);
    add('AGENTS.md routing', hasRouting ? 'pass' : 'warn',
      hasRouting ? '' : (agentsText.includes('<!-- asdlc:routing -->') ? 'outdated (run `asdlc doctor --fix`)' : 'missing (run `asdlc init`)'));

    const gstatus = graphStatus(repoRoot);
    add('knowledge graph', gstatus === 'fresh' ? 'pass' : 'warn', gstatus);

    const drift = checkHarnessDrift(repoRoot);
    add('harness lock', drift.status === 'up-to-date' ? 'pass' : 'warn', drift.detail);

    gi = path.join(repoRoot, '.gitignore');
    ignored = exists(gi) && readText(gi).split(/\r?\n/).some((l) => l.trim() === GITIGNORE_LINE);
    add('graphify-out ignored', ignored ? 'pass' : 'warn', ignored ? '' : `add ${GITIGNORE_LINE} to .gitignore`);

    // 3) Agent Tools & Slash-Command Parity Checks
    detectedTools = detectTools(repoRoot);
    if (detectedTools.length === 0) {
      add('agent tools', 'pass', 'none detected (.agents used as default)');
    } else {
      for (const toolId of detectedTools) {
        const health = checkToolHealth(repoRoot, toolId);
        if (health) {
          add(`tool: ${health.name}`, health.status, health.detail);
        }
      }
    }
  }

  const changeId = opts.changeId || opts.change || null;
  if (!isGlobal && repoRoot && changeId && hasProject) {
    const slug = toChangeSlug(changeId);
    if (opts.fix) {
      const repaired = repairChangeState({ repoRoot, slug });
      if (repaired.repaired.length > 0) {
        log.ok(`deterministic recovery repaired: ${repaired.repaired.join(', ')}`);
      }
    }
    const contractReport = validateChangeContracts({ repoRoot, slug });
    for (const c of contractReport.checks) {
      add(`change:${c.name}`, c.status, c.detail);
    }
  }

  let failed = 0;
  for (const r of rows) {
    if (r.status === 'fail') failed += 1;
  }

  if (opts.json) {
    jsonOut({
      ok: failed === 0,
      failed,
      checks: rows,
    });
    return failed ? 1 : 0;
  }

  log.info('');
  for (const r of rows) {
    const badge = { pass: 'PASS', warn: 'WARN', fail: 'FAIL' }[r.status];
    log.plain(`  [${badge}] ${r.name}`);
    if (r.detail) log.plain(`        ${dim(r.detail)}`);
  }
  log.info('');

  if (opts.fix) {
    log.step('attempting automated remediation (--fix)...');

    // 1. Managed schema
    if (!schemaCheck.ok) {
      try { installSchema(); log.ok('fixed: synced managed schema'); } catch (e) { log.warn(`fix failed for schema: ${e.message}`); }
    }

    // 2. .gitignore graphify-out
    if (gi && !ignored) {
      try {
        const text = exists(gi) ? readText(gi) : '';
        writeText(gi, `${text.trimEnd()}\n${GITIGNORE_LINE}\n`);
        log.ok('fixed: added graphify-out/ to .gitignore');
      } catch (e) { log.warn(`fix failed for .gitignore: ${e.message}`); }
    }

    // 3. Clean up stale .githooks config if present
    if (staleHooksPath && repoRoot) {
      try {
        git(['config', '--unset', 'core.hooksPath'], repoRoot, { allowFail: true });
        log.ok('fixed: removed stale core.hooksPath=.githooks');
      } catch (e) { log.warn(`fix failed for core.hooksPath: ${e.message}`); }
    }

    // 5. AGENTS.md routing
    if (!hasRouting) {
      try {
        refreshAgents(repoRoot);
        log.ok('fixed: refreshed AGENTS.md routing');
      } catch (e) { log.warn(`fix failed for AGENTS.md: ${e.message}`); }
    }

    // 6. Graphify install
    if (!graphifyAvailable()) {
      try {
        const g = ensureGraphify();
        if (g.installed) log.ok('fixed: installed graphify CLI');
      } catch (e) { log.warn(`fix failed for graphify: ${e.message}`); }
    }

    // 7. Tool skills & slash commands remediation
    if (detectedTools && detectedTools.length > 0) {
      try {
        installSkills(repoRoot, detectedTools);
        installCommands(repoRoot, detectedTools);
        log.ok('fixed: synchronized skills and commands for detected tools');
      } catch (e) { log.warn(`fix failed for tool parity: ${e.message}`); }
    }
    log.info('');
  }

  log.plain(failed ? `doctor: ${failed} critical issue(s)` : 'doctor: ok');
  return failed ? 1 : 0;
}

function compare(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i += 1) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}

function openNav(repoRoot) { return openspecVersion(repoRoot); }

/**
 * M3/M4 deep harness contract probe (SDD §6 / §10): non-interactive round-trip probe
 * beyond `--version` — verifies JSON output parsing, session-ID parsing, and timeout handling.
 */
export async function doctorHarnessProbe(name, opts = {}) {
  const repoRoot = opts.global ? null : resolveRepoRoot(opts);
  const hCfg = name && String(name).trim()
    ? { harness: String(name).trim() }
    : resolveHarnessConfig({ repoRoot });
  const probe = await probeHarnessRoundTrip(hCfg.harness, {
    adapterOverride: opts.probeAdapterOverride,
    cwd: repoRoot || process.cwd(),
    timeoutMs: opts.probeTimeoutMs ? Number(opts.probeTimeoutMs) : 20000,
  });

  if (opts.json) {
    jsonOut({
      ok: probe.ok,
      harness: probe.harness,
      command: probe.command,
      version: probe.version,
      stage: probe.stage,
      jsonRoundTrip: probe.jsonRoundTrip,
      sessionIdParsed: probe.sessionIdParsed,
      timeoutHandled: probe.timeoutHandled,
      timeoutCleanly: probe.timeoutCleanly,
      sessionId: probe.sessionId,
      error: probe.error || null,
    });
  } else {
    log.info('');
    log.info(`Harness contract probe: ${probe.harness} (${probe.command})`);
    const badge = (ok) => (ok ? 'PASS' : 'FAIL');
    log.plain(`  [${badge(probe.ok)}] binary + version            ${probe.version || probe.error || 'n/a'}`);
    log.plain(`  [${badge(probe.jsonRoundTrip)}] JSON round-trip output  ${probe.jsonRoundTrip ? 'ok' : probe.error || 'n/a'}`);
    log.plain(`  [${badge(probe.sessionIdParsed)}] session-ID parsing       ${probe.sessionId ? `parsed (${probe.sessionId})` : 'adapter exposes session IDs'}`);
    log.plain(`  [${badge(probe.timeoutHandled)}] timeout handling         ${probe.timeoutCleanly ? 'clean HARNESS_TIMEOUT' : 'completed within window'}${probe.error && probe.jsonRoundTrip ? ` (${probe.error})` : ''}`);
    log.info('');
    log.plain(probe.ok ? `harness probe: ok (${probe.harness})` : `harness probe: FAILED (${probe.harness})`);
  }
  return probe.ok ? 0 : 1;
}

export function register(program) {
  program
    .command('doctor [changeId]')
    .description('check the environment + repo setup health (with optional --fix / change diagnostics)')
    .option('-g, --global', 'check global toolchain and agent skills only (for CI/headless environments)')
    .option('--change <id>', 'validate change contracts and optionally repair deterministic drift')
    .option('--fix', 'automatically remediate fixable environment and configuration drift')
    .option('--probe-harness [name]', 'run a non-interactive harness contract round-trip probe (JSON output, session-ID parsing, timeout handling)')
    .option('--json', 'output machine-readable JSON')
    .option('--repo-root <path>')
    .action(async (changeId, opts) => {
      if (changeId) opts.changeId = changeId;
      if (opts.probeHarness !== undefined && opts.probeHarness !== false) {
        process.exitCode = await doctorHarnessProbe(opts.probeHarness === true ? null : opts.probeHarness, opts);
        return;
      }
      process.exitCode = doctor(opts);
    });
}
