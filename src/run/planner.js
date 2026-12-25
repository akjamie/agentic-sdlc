import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { exists, readText, writeText, ensureDir, walkFiles } from '../lib/fs.js';
import { changeDir, sddChangeDir, sddRunDir, resolveTasksYamlPath } from '../lib/paths.js';
import { resolveHarnessConfig } from '../lib/config.js';
import { loadPolicy, matchesAny } from '../lib/policy.js';
import { fail } from '../lib/errors.js';
import { log } from '../lib/log.js';
import { runLint } from '../commands/lint.js';
import { parseSpecAcceptanceCriteria, generateTasksFromSpecs } from '../lib/tasks-gen.js';
import { parseImpactPaths, validateTasksDag } from './tasks-schema.js';
import { probeHarness, invokeHarness } from './harness.js';
import { stringifyYaml } from '../lib/yaml.js';
import { git } from '../lib/git.js';
import { resolveTopology } from '../lib/level.js';
import { createPlanTui } from '../lib/tui.js';

function listDirtyOutsideChangeDir(repoRoot, slug) {
  const prefix = `openspec/changes/${slug}/`;
  const split = (out) => String(out || '')
    .split(/\r?\n/)
    .map((s) => s.trim().replace(/\\/g, '/'))
    .filter((s) => s && !s.startsWith(prefix) && !s.startsWith('.sdd/'));
  const tracked = split(git(['diff', '--name-only', 'HEAD'], repoRoot, { allowFail: true }));
  const untracked = split(git(['ls-files', '--others', '--exclude-standard'], repoRoot, { allowFail: true }));
  return new Set([...tracked, ...untracked]);
}

export function revertNewOutsideChangeDir(repoRoot, slug, preDirty = new Set()) {
  const after = listDirtyOutsideChangeDir(repoRoot, slug);
  const reverted = [];
  for (const rel of after) {
    if (preDirty.has(rel)) continue;
    const existsAtHead = git(['cat-file', '-e', `HEAD:${rel}`], repoRoot, { allowFail: true }) !== null;
    if (existsAtHead) {
      git(['checkout', 'HEAD', '--', rel], repoRoot, { allowFail: true });
    } else {
      git(['rm', '-f', '--ignore-unmatch', '--', rel], repoRoot, { allowFail: true });
      const abs = path.join(repoRoot, rel);
      try { fs.rmSync(abs, { force: true }); } catch { /* ignore */ }
      // Prune empty parent directories left behind (e.g. apps/server after deleting .gitkeep).
      let dir = path.dirname(abs);
      const stopRoot = path.resolve(repoRoot);
      while (path.resolve(dir) !== stopRoot && path.resolve(dir).startsWith(stopRoot + path.sep)) {
        try {
          if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
          else break;
        } catch {
          break;
        }
        dir = path.dirname(dir);
      }
    }
    reverted.push(rel);
  }
  return reverted;
}

/**
 * Extract `- [OPEN] <question>` lines from clarifications.md.
 * These are the material forks the planning harness wants the human author to settle.
 */
export function extractOpenQuestions(clarText) {
  return String(clarText ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /\[OPEN\]/i.test(l))
    .map((l) => l.replace(/\[OPEN\]/i, '').replace(/^\s*[-*]\s*/, '').trim());
}

/**
 * Build the planning-harness prompt for one authoring round.
 * The harness is told where each artifact lives, the exact output contract, and the
 * `- [OPEN] ...` clarifications format so the CLI can drive an interactive round.
 */
export function buildSpecAuthoringPrompt({ slug, requirement, round = 1, intakeNote = '', designSeeded = false, answered = [] } = {}) {
  const lines = [
    `You are the spec-planning engineer for OpenSpec change '${slug}' in this repository (cwd is the repo root).`,
    `Requirement: "${requirement}"`,
    '',
    'Author or finalize the spec artifacts for this change. Respect existing files: do NOT delete',
    'explore.md or clarifications.md; rewrite/refine them as needed.',
    '',
    'Artifacts to author (all paths relative to cwd):',
    '- `openspec/changes/' + slug + '/proposal.md` — MUST contain a `## Impact` section with a fenced ```yaml paths:``` block listing repo-relative paths (no root-level `**`).',
    '- `openspec/changes/' + slug + '/specs/**/*.md` — OpenSpec capability delta with `### Requirement:` groups and BDD `#### Scenario:` blocks. Include ONLY **new or modified** requirements/ACs — do NOT copy unchanged living-spec requirements from `openspec/specs/**` into this change delta (every Requirement here becomes an execution task in `tasks.md` and `tasks.yaml` 1:1). Keep total `### Requirement:` count cohesive: target 3-6 vertical-slice Requirements per change (soft ceiling 8), grouping closely related behaviors as multiple `#### Scenario:` and AC lines inside one Requirement rather than splitting into 10+ micro-requirements.',
    '- Acceptance criteria as `- [ ] AC<n>: <description> (test: <path>)` lines under each Requirement.',
    '- `openspec/changes/' + slug + '/design.md` — technical design' + (designSeeded ? ' (template already seeded — fill it in)' : ' (only if the requirement involves UI/API/security/NFR complexity)') + '.',
    '- `openspec/changes/' + slug + '/tasks.md` — concise execution checklist matching the spec 1:1 (target 3-6 vertical, independently verifiable slices; soft ceiling 8; one task per Requirement/capability, not one task per micro-step). Do NOT split TDD into separate [TEST]/[IMPL] tasks — one task runs its own red→green loop. Mention target file paths only as hints; do not prescribe internal class/function names unless architecturally required.',
    '',
    'Clarifications contract:',
    '- If a material design fork genuinely requires the human author, record it in',
    '  `openspec/changes/' + slug + '/clarifications.md` under `## Open questions` as ONE line per fork: `- [OPEN] <question> (recommended: <default>)`.',
    '- Do NOT raise questions you can answer from the codebase, explore.md, or the requirement.',
    '- If there are no open questions, settle the `## Open questions` section (leave it as `<!-- none -->`) and finalize every artifact above.',
    '',
    'Do NOT create git commits. Do NOT modify files outside openspec/changes/' + slug + '/.',
    '',
    'Efficiency: OpenCode CLI does not stream step output while the model is reasoning. Keep exploration focused on',
    'the files needed to author these artifacts (explore.md, clarifications.md, intake notes, relevant source/types);',
    'avoid reading entire test suites unless required, and author artifacts in small focused tool calls promptly.',
  ];
  if (answered.length > 0) {
    lines.push('', 'Human answers to your previously raised questions:');
    for (const a of answered) lines.push(`- ${a}`);
    lines.push('', 'Fold these answers into the settled decisions and finalize the artifacts.');
  }
  if (intakeNote) {
    lines.push('', 'Intake context:', intakeNote);
  }
  lines.push('', `Round: ${round}. End your response with a JSON object {"ok": true, "round": ${round}, "changeId": "${slug}"}.`);
  return lines.join('\n');
}

function inferTaskScope(acs, envelope) {
  const testPaths = [...new Set(acs.map((a) => String(a.testPath || '').replace(/\\/g, '/').trim()).filter(Boolean))];
  if (envelope.length === 0) return testPaths;

  const sourceCandidates = [];
  const testCandidates = [];
  for (const env of envelope) {
    const envNorm = env.replace(/\\/g, '/').trim();
    const matchesAnyTest = testPaths.some((tp) => matchesAny(tp, [envNorm]));
    if (matchesAnyTest) {
      testCandidates.push(envNorm);
      continue;
    }
    const staticPrefix = envNorm.split(/[*?[{]/)[0].replace(/\/+$/, '');
    const prefixSegs = staticPrefix.split('/').filter(Boolean);
    const genericSegs = new Set(['src', 'test', 'tests', 'lib', 'app', 'apps', 'packages', 'dist', 'build', 'docs', 'spec', 'specs']);
    const sharesSpecificSegment = testPaths.some((tp) => {
      const tpSegs = tp.split('/').filter(Boolean);
      return prefixSegs.some((seg) => seg && !genericSegs.has(seg.toLowerCase()) && tpSegs.includes(seg));
    });
    const acText = acs.map((a) => `${a.requirement || ''} ${a.text || ''}`).join(' ');
    const referenced = Boolean(staticPrefix) && acText.includes(staticPrefix);
    if (sharesSpecificSegment || referenced) sourceCandidates.push(envNorm);
  }

  const chosen = [];
  const add = (p) => {
    const norm = p.replace(/\\/g, '/').trim();
    if (norm && !chosen.includes(norm)) chosen.push(norm);
  };
  for (const env of sourceCandidates) add(env);
  // Keep a matching test-directory glob only when no narrower source path exists (e.g. a single package glob).
  if (sourceCandidates.length === 0) {
    for (const env of testCandidates) add(env);
  }
  for (const tp of testPaths) {
    if (matchesAny(tp, envelope)) add(tp);
  }
  return chosen.length > 0 ? chosen : [...envelope];
}

/**
 * Deterministically compile `.sdd/changes/<slug>/tasks.yaml` from spec ACs + the
 * Impact envelope when the harness did not (or a user wants a safe default DAG).
 * One vertical-slice task per Requirement group with a narrowed task scope; no
 * synthetic Red/Green tasks or heuristic dependency fan-in.
 * Idempotent: never overwrites an existing tasks.yaml.
 */
export function generateTasksYamlFromSpecs(repoRoot, slug) {
  const cdir = changeDir(repoRoot, slug);
  const target = resolveTasksYamlPath(repoRoot, slug);
  if (exists(target) && readText(target).trim().length > 0) {
    return { generated: false, reason: 'already_exists', path: target };
  }

  const specsDir = path.join(cdir, 'specs');
  if (!exists(specsDir)) {
    return { generated: false, reason: 'no_specs', path: target };
  }
  const specFiles = walkFiles(specsDir).filter((f) => f.endsWith('spec.md'));
  const allAcs = specFiles.flatMap((rel) => parseSpecAcceptanceCriteria(readText(path.join(specsDir, rel))));
  if (allAcs.length === 0) {
    return { generated: false, reason: 'no_acs', path: target };
  }

  const proposalPath = path.join(cdir, 'proposal.md');
  const impact = exists(proposalPath)
    ? parseImpactPaths(readText(proposalPath))
    : { found: false, paths: [], error: 'proposal.md missing' };
  const envelope = impact.found && !impact.error ? impact.paths : [];

  const groups = new Map();
  for (const ac of allAcs) {
    const key = ac.requirement || 'General';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(ac);
  }

  const tasks = [];
  let idx = 1;
  for (const [req, acs] of groups) {
    tasks.push({
      id: `T${idx}`,
      title: req,
      ac: acs.map((a) => a.id),
      scope: inferTaskScope(acs, envelope),
    });
    idx += 1;
  }

  const doc = { version: 1, tasks };
  const dagCheck = validateTasksDag(doc, { specAcs: allAcs, impactPaths: envelope });
  if (!dagCheck.ok) {
    return { generated: false, reason: 'dag_invalid', errors: dagCheck.errors, path: target };
  }

  ensureDir(sddChangeDir(repoRoot, slug));
  writeText(target, stringifyYaml(doc));
  return { generated: true, path: target, taskCount: tasks.length, acCount: allAcs.length };
}

/**
 * Move answered `- [OPEN]` lines out of `## Open questions` into `## Settled decisions`
 * with the human answers appended. Returns how many questions were settled.
 */
export function settleClarifications(cdir, answers = []) {
  const clarPath = path.join(cdir, 'clarifications.md');
  if (!exists(clarPath)) return 0;
  const text = readText(clarPath);
  const lines = text.split(/\r?\n/);
  const settled = [];
  const out = [];
  let inOpen = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^##\s*Open questions/i.test(trimmed)) inOpen = true;
    else if (/^##\s/i.test(trimmed)) inOpen = false;

    if (/\[OPEN\]/i.test(line)) {
      const q = line.replace(/\[OPEN\]/i, '').replace(/^\s*[-*]\s*/, '').trim();
      const answer = answers.length > 0 ? answers.shift() : null;
      settled.push(`- ${q} -> ${answer ?? '(declined to answer)'}`);
      if (inOpen) continue; // drop the marker from the Open questions section
    }
    out.push(line);
  }

  if (settled.length === 0) return 0;
  const settledBlock = `\n${settled.join('\n')}\n`;
  const outText = out.join('\n');
  let final;
  if (/##\s*Settled decisions/i.test(outText)) {
    final = outText.replace(/(##\s*Settled decisions[^\n]*\n)/i, `$1${settledBlock}`);
  } else {
    final = `${outText.trimEnd()}\n\n## Settled decisions\n${settledBlock}`;
  }
  writeText(clarPath, final);
  return settled.length;
}

function askViaStdin(questions) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answers = [];
  const ask = (i) => new Promise((resolve) => {
    if (i >= questions.length) return resolve();
    rl.question(`\n[asdlc] ${questions[i]}\n> `, (a) => {
      answers.push(a.trim() || '(declined to answer)');
      resolve(ask(i + 1));
    });
  });
  return ask(0).then(() => { rl.close(); return answers; });
}

function resolvePlanStallTimeoutMs(opts = {}, pol = null) {
  const configured = opts.planStallTimeoutMs ?? pol?.runner?.plan_stall_timeout_ms;
  const ms = Number(configured);
  // OpenCode CLI emits no stdout while a reasoning step is generating (events
  // arrive at step boundaries). A 5-minute silence budget avoids killing valid
  // long reasoning turns while still surfacing a genuinely dead stream.
  return Number.isFinite(ms) && ms > 0 ? ms : 300000;
}

function resolvePlanStallRetries(opts = {}, pol = null) {
  const configured = opts.planStallRetries ?? pol?.runner?.plan_stall_retries ?? pol?.runner?.transient_retries;
  if (configured === undefined || configured === null) return 3;
  const n = Number(configured);
  if (!Number.isFinite(n) || n < 0) return 3;
  return Math.min(5, Math.floor(n));
}

async function invokePlanningHarness({ opts = {}, args, onInterrupt = null }) {
  if (opts.signal) return invokeHarness({ ...args, signal: opts.signal });
  const ac = new AbortController();
  let interrupted = false;
  const onSignal = () => {
    interrupted = true;
    if (typeof onInterrupt === 'function') {
      try { onInterrupt(); } catch { /* ignore UI cleanup errors */ }
    }
    log.warn(`[standalone] interrupt received — stopping '${args.harness}' child process...`);
    ac.abort();
  };
  // `once` listeners restore Node's default hard-exit behavior for a second Ctrl+C.
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    const result = await invokeHarness({ ...args, signal: ac.signal });
    return interrupted ? { aborted: true } : result;
  } catch (err) {
    if (interrupted || ac.signal.aborted || err?.code === 'ABORTED') {
      return { aborted: true };
    }
    throw err;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}

/**
 * Retry a stalled planning harness with a fresh process/session. OpenCode's
 * model stream can occasionally hang without an error; a fresh request usually
 * recovers instead of failing the whole change. Interrupts are never retried.
 */
async function invokePlanningHarnessWithRetry({ opts = {}, pol = null, args, onInterrupt = null, onRetry = null }) {
  const maxRetries = resolvePlanStallRetries(opts, pol);
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await invokePlanningHarness({ opts, args, onInterrupt });
    } catch (err) {
      if (err?.code !== 'HARNESS_STALLED' || attempt > maxRetries) throw err;
      log.warn(`[standalone] planning harness '${args.harness}' made no progress for ${args.idleTimeoutMs}ms (attempt ${attempt}/${maxRetries + 1}); retrying with a fresh session...`);
      if (args.logPath) {
        const archived = args.logPath.replace(/\.log$/i, `.attempt-${attempt}.log`);
        try {
          if (fs.existsSync(args.logPath)) fs.renameSync(args.logPath, archived);
        } catch { /* ignore log archive errors */ }
      }
      if (typeof onRetry === 'function') {
        try { onRetry(attempt, err); } catch { /* ignore UI progress errors */ }
      }
      const delayMs = Number(opts.planStallRetryDelayMs);
      await new Promise((resolve) => setTimeout(resolve, Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : 500));
    }
  }
}

export function buildSpecReviewFixPrompt({ slug, prRef, round = 1, findings = [] } = {}) {
  const lines = [
    `You are repairing Spec PR #${prRef} review findings for OpenSpec change '${slug}' in this repository (cwd is the repo root).`,
    `Review round: ${round}.`,
    '',
    'Address EVERY actionable review finding below. Blocker and Major findings must be resolved in the spec/design text; advisory findings should be addressed when reasonable.',
    '',
    'Review findings:',
  ];
  findings.forEach((f, idx) => {
    const loc = f.path ? ` @ ${f.path}${f.line ? `:${f.line}` : ''}` : '';
    const author = f.author ? ` (${f.author})` : '';
    lines.push('', `### Finding ${idx + 1}${loc}${author}`, String(f.body || f.latestBody || '').trim());
  });
  lines.push(
    '',
    'Rules:',
    `- Amend ONLY files under \`openspec/changes/${slug}/\` (proposal.md, specs/**/*.md, design.md, tasks.md, clarifications.md if needed).`,
    '- Preserve settled decisions and existing requirements unless a review finding explicitly requires changing them.',
    '- Make every new/changed requirement testable with BDD scenarios and ACs mapped to concrete test paths.',
    '- Do NOT create git commits. Do NOT modify source code or files outside the change directory.',
    `- End your response with a JSON object {"ok": true, "changeId": "${slug}", "addressed": <number>}.`,
  );
  return lines.join('\n');
}

/**
 * Standalone spec-PR review fix: drives the planning harness to amend only
 * openspec/changes/<slug>/ using the actionable review findings, then refreshes
 * the native tasks.md projection. Does not commit (caller owns git lifecycle).
 */
export async function fixSpecFromReviewWithHarness({
  repoRoot,
  slug,
  prRef,
  round = 1,
  findings = [],
  opts = {},
}) {
  const hCfg = resolveHarnessConfig({
    cliHarness: opts.harness,
    cliImplModel: opts.model,
    repoRoot,
  });
  const probe = await probeHarness(hCfg.harness, { adapterOverride: opts.adapterOverride });
  if (!probe.ok) {
    fail(`Harness '${hCfg.harness}' is not available for spec review fixes`, {
      code: 'HARNESS_UNAVAILABLE',
      hint: `Install/authenticate '${probe.command}' or amend the spec manually then run \`asdlc lint ${slug}\`.`,
    });
  }
  const pol = loadPolicy(repoRoot);
  const allowAutoApprove = pol?.runner?.allow_auto_approve !== false;
  const planTimeoutMs = Number(opts.planTimeoutMs) || 600000;
  const planStallTimeoutMs = resolvePlanStallTimeoutMs(opts, pol);
  const logPath = path.join(sddRunDir(repoRoot, slug, 'plan'), `spec-review-fix-r${round}.log`);

  if (!opts.json && !opts.quiet) {
    log.step(`[PR #${prRef}] invoking ${hCfg.harness}${hCfg.implModel ? ` (${hCfg.implModel})` : ''} to address ${findings.length} spec review finding(s)...`);
    if (opts.verbose) log.info(`  log: ${path.relative(repoRoot, logPath)}`);
  }

  const invocation = await invokePlanningHarnessWithRetry({
    opts,
    pol,
    args: {
      harness: hCfg.harness,
      role: 'impl',
      model: hCfg.implModel,
      prompt: buildSpecReviewFixPrompt({ slug, prRef, round, findings }),
      cwd: repoRoot,
      timeoutMs: planTimeoutMs,
      idleTimeoutMs: planStallTimeoutMs,
      allowAutoApprove,
      logPath,
      adapterOverride: opts.adapterOverride,
    },
  });
  if (invocation?.aborted) return { aborted: true };

  const native = generateTasksFromSpecs(repoRoot, slug, { force: true });
  if (native.generated && !opts.json && !opts.quiet) {
    log.ok(`refreshed native tasks.md (${native.taskCount} TDD task(s))`);
  }
  return { aborted: false, tasksGenerated: native.generated, taskCount: native.taskCount || 0 };
}

/**
 * Standalone (no IDE agent) `asdlc new` driver:
 * scaffold is done by `newChange`; this drives the configured planning harness to author
 * proposal.md / specs / design.md / tasks.md / tasks.yaml, collects human answers to
 * `- [OPEN]` clarifications interactively (or via `opts.answers` in non-interactive runs),
 * ensures a valid tasks.yaml exists, then runs `asdlc lint`.
 */
export async function driveSpecAuthoring({ repoRoot, slug, requirement, opts = {} }) {
  const hCfg = resolveHarnessConfig({
    cliHarness: opts.harness,
    cliImplModel: opts.model,
    repoRoot,
  });
  const pol = loadPolicy(repoRoot);
  const allowAutoApprove = pol?.runner?.allow_auto_approve !== false;

  const probe = await probeHarness(hCfg.harness, { adapterOverride: opts.adapterOverride });
  if (!probe.ok) {
    fail(`Harness '${hCfg.harness}' is not available for standalone spec authoring`, {
      code: 'HARNESS_UNAVAILABLE',
      hint: `Install/authenticate '${probe.command}' or run \`asdlc new --scaffold-only\` and author the spec inside an AI agent session.`,
    });
  }

  const cdir = changeDir(repoRoot, slug);
  const maxRounds = Number(opts.planRounds) || 3;
  // Unconsumed injected answers (FIFO) vs. accumulated "question -> answer" history
  // handed back to the harness. Keeping them separate prevents round-1 history strings
  // from being consumed as answers to round-2 questions.
  const answers = Array.isArray(opts.answers) ? [...opts.answers] : [];
  const settledHistory = [];
  const intakeIndexPath = path.join(cdir, 'intake', 'index.yaml');
  const intakeNote = exists(intakeIndexPath)
    ? `Read openspec/changes/${slug}/intake/index.yaml and the captured files under openspec/changes/${slug}/intake/ before authoring.`
    : '';
  const designSeeded = exists(path.join(cdir, 'design.md'));
  const planTimeoutMs = Number(opts.planTimeoutMs) || 600000;
  const planStallTimeoutMs = resolvePlanStallTimeoutMs(opts, pol);
  const idleHeartbeatMs = Number(opts.heartbeatMs) || 30000;

  const snapshotChangeFiles = () => {
    const snap = new Map();
    if (!exists(cdir)) return snap;
    for (const rel of walkFiles(cdir)) {
      if (!rel.endsWith('.md') && !rel.endsWith('.yaml')) continue;
      if (rel.startsWith('intake/')) continue;
      try {
        const st = fs.statSync(path.join(cdir, rel));
        snap.set(rel, { sig: `${st.size}:${Math.trunc(st.mtimeMs)}`, size: st.size });
      } catch { /* ignore */ }
    }
    return snap;
  };

  const topo = resolveTopology({ repoRoot, slug, cliMode: opts.mode });
  const tui = createPlanTui({
    slug,
    level: topo?.effectiveLevel || '',
    track: topo?.isSinglePr ? 'single-pr' : 'dual-pr',
    harness: hCfg.harness,
    model: hCfg.implModel,
    intakeAttached: intakeNote ? `openspec/changes/${slug}/intake/` : '',
    verbosity: opts.quiet ? 'quiet' : (opts.verbose ? 'verbose' : 'normal'),
  });
  if (!opts.json) {
    tui.printBanner();
  }

  for (let round = 1; round <= maxRounds; round += 1) {
    const prompt = buildSpecAuthoringPrompt({
      slug,
      requirement,
      round,
      intakeNote,
      designSeeded,
      answered: settledHistory,
    });
    const roundLogPath = path.join(sddRunDir(repoRoot, slug, 'plan'), `round-${round}.log`);
    if (!opts.json) {
      tui.startRound(round, maxRounds, path.relative(repoRoot, roundLogPath));
    }
    const startedAt = Date.now();
    let lastActivityAt = startedAt;
    let prevSnap = snapshotChangeFiles();
    let roundAborted = false;

    const monitor = setInterval(() => {
      if (roundAborted) return;
      const now = Date.now();
      const curSnap = snapshotChangeFiles();
      for (const [rel, info] of curSnap.entries()) {
        const prev = prevSnap.get(rel);
        if (!prev || prev.sig !== info.sig) {
          const kb = (info.size / 1024).toFixed(1);
          if (!opts.json) {
            tui.handleFile(prev ? 'updated' : 'created', rel, kb);
          }
          lastActivityAt = now;
        }
      }
      prevSnap = curSnap;

      const idleMs = now - lastActivityAt;
      if (idleMs >= idleHeartbeatMs && !opts.json) {
        const idleSec = Math.round(idleMs / 1000);
        const totalSec = Math.round((now - startedAt) / 1000);
        tui.handleIdle(idleSec, totalSec, Math.round(planStallTimeoutMs / 1000));
      }
    }, 2000);
    monitor.unref?.();
    try {
      const invocation = await invokePlanningHarnessWithRetry({
        opts,
        pol,
        args: {
          harness: hCfg.harness,
          role: 'impl',
          model: hCfg.implModel,
          prompt,
          cwd: repoRoot,
          timeoutMs: planTimeoutMs,
          idleTimeoutMs: planStallTimeoutMs,
          allowAutoApprove,
          logPath: roundLogPath,
          adapterOverride: opts.adapterOverride,
          onStdout: () => { lastActivityAt = Date.now(); },
          onStderr: () => { lastActivityAt = Date.now(); },
        },
        onInterrupt: () => {
          roundAborted = true;
          if (!opts.json) tui.stop();
        },
        onRetry: () => {
          lastActivityAt = Date.now();
          if (!opts.json) {
            const totalSec = Math.round((Date.now() - startedAt) / 1000);
            tui.handleIdle(0, totalSec, Math.round(planStallTimeoutMs / 1000));
          }
        },
      });
      if (invocation?.aborted) roundAborted = true;
    } finally {
      clearInterval(monitor);
      if (!opts.json) tui.stop();
    }
    if (roundAborted) {
      if (!opts.json) log.warn('[standalone] spec authoring aborted by interrupt.');
      return 130;
    }
    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    if (!opts.json) {
      tui.finishRound(round, maxRounds, elapsedSec);
    }

    const clarPath = path.join(cdir, 'clarifications.md');
    const open = exists(clarPath) ? extractOpenQuestions(readText(clarPath)) : [];
    if (open.length === 0) {
      log.ok(`[standalone] planning round ${round}: no open clarifications — spec authoring settled.`);
      break;
    }
    log.info(`[standalone] planning round ${round}: ${open.length} material question(s) need the author.`);
    if (!opts.json) {
      for (const q of open) log.plain(`  ? ${q}`);
    }
    let collected = [];
    if (answers.length > 0) {
      collected = answers.splice(0, open.length);
    } else if (process.stdin.isTTY) {
      collected = await askViaStdin(open);
    } else {
      // Non-interactive with no injected answers: give the harness another round to
      // self-settle (recording context-inferred decisions); unresolved questions are
      // surfaced by lint and remain in clarifications.md.
      log.warn(`[standalone] non-interactive stdin: no answers for ${open.length} question(s); letting the planning harness settle them itself.`);
      continue;
    }
    if (collected.length > 0) {
      // Build the history entries BEFORE settling: settleClarifications consumes the
      // answers array it is given.
      const historyEntries = collected.map((a, i) => `${open[i]} -> ${a}`);
      const n = settleClarifications(cdir, [...collected]);
      log.ok(`[standalone] recorded ${n} settled decision(s); re-invoking planning harness...`);
      settledHistory.push(...historyEntries);
    }
  }

  // Ensure native tasks.md exists; .sdd/<slug>/tasks.yaml is compiled at `apply` start.
  const native = generateTasksFromSpecs(repoRoot, slug);
  if (native.generated) log.ok(`generated native tasks.md (${native.taskCount} TDD task(s))`);

  if (!opts.json && !opts.quiet) log.info(`[standalone] running \`asdlc lint ${slug}\`...`);
  const lintResults = [];
  let lintCode = runLint(slug, { repoRoot, quiet: Boolean(opts.json || opts.quiet), outResults: lintResults });
  if (lintCode !== 0 && Number(opts.lintRepairRounds ?? 2) > 0) {
    lintCode = await repairLintWithHarness({ repoRoot, slug, initialResults: lintResults, opts });
  }
  return lintCode;
}

/**
 * Bounded self-healing loop for deterministic `asdlc lint` blockers:
 * feeds failing lint diagnostics back to the planning harness (up to 2 rounds),
 * refreshes `tasks.md`, and re-runs `asdlc lint`.
 */
export async function repairLintWithHarness({ repoRoot, slug, initialResults = [], opts = {} }) {
  const hCfg = resolveHarnessConfig({
    cliHarness: opts.harness,
    cliImplModel: opts.model,
    repoRoot,
  });
  const probe = await probeHarness(hCfg.harness, { adapterOverride: opts.adapterOverride });
  if (!probe.ok) {
    fail(`Harness '${hCfg.harness}' is not available for lint auto-repair`, {
      code: 'HARNESS_UNAVAILABLE',
      hint: `Install/authenticate '${probe.command}' or fix the lint blockers manually.`,
    });
  }

  const pol = loadPolicy(repoRoot);
  const allowAutoApprove = pol?.runner?.allow_auto_approve !== false;
  const maxRepairRounds = Math.max(1, Number(opts.lintRepairRounds ?? 2));
  const planTimeoutMs = Number(opts.planTimeoutMs) || 600000;
  const planStallTimeoutMs = resolvePlanStallTimeoutMs(opts, pol);
  let currentResults = [...initialResults];
  let lintCode = currentResults.some((r) => r.status === 'fail') ? 1 : 0;
  let repairedAny = false;

  for (let round = 1; round <= maxRepairRounds && lintCode !== 0; round += 1) {
    const blockers = currentResults
      .filter((r) => r.status === 'fail' && r.name !== 'clarifications')
      .map((r) => `- [${r.name}] ${r.detail || 'failed'}`);
    if (blockers.length === 0) break;

    const repairLogPath = path.join(sddRunDir(repoRoot, slug, 'plan'), `lint-fix-${round}.log`);
    if (!opts.json && !opts.quiet) {
      log.warn(`[standalone] lint found ${blockers.length} blocker(s); running self-heal round ${round}/${maxRepairRounds} via '${hCfg.harness}'...`);
      log.info(`[standalone]   live log: ${path.relative(repoRoot, repairLogPath)}`);
    }
    const prompt = [
      `You are repairing deterministic \`asdlc lint\` blockers for OpenSpec change \`${slug}\` under \`openspec/changes/${slug}/\`.`,
      `Fix ONLY the following lint failures while preserving settled decisions in \`clarifications.md\` and existing requirements:`,
      ...blockers,
      `Rules:`,
      `- For R5-scenario-coverage: ensure every \`#### Scenario:\` block has a corresponding Acceptance Criterion in the same \`spec.md\` file (1:1 coverage).`,
      `- For Impact envelope: ensure every path in \`proposal.md\` \`## Impact\` resides under an existing parent directory or is a valid root file.`,
      `- Do NOT create, modify, or delete ANY file outside \`openspec/changes/${slug}/\` (never create \`.gitkeep\` or placeholder directories to satisfy Impact envelope — fix the paths in \`proposal.md\` instead).`,
      `- Do NOT modify or auto-settle \`[OPEN]\` questions in \`clarifications.md\`.`,
    ].join('\n');

    const preRepairOutside = listDirtyOutsideChangeDir(repoRoot, slug);
    const repairInvocation = await invokePlanningHarnessWithRetry({
      opts,
      pol,
      args: {
        harness: hCfg.harness,
        role: 'impl',
        model: hCfg.implModel,
        prompt,
        cwd: repoRoot,
        timeoutMs: planTimeoutMs,
        idleTimeoutMs: planStallTimeoutMs,
        logPath: repairLogPath,
        allowAutoApprove,
        adapterOverride: opts.adapterOverride,
      },
    });
    const revertedOutside = revertNewOutsideChangeDir(repoRoot, slug, preRepairOutside);
    if (revertedOutside.length > 0 && !opts.json && !opts.quiet) {
      log.warn(`[standalone] lint auto-repair touched out-of-spec path(s); reverted: ${revertedOutside.slice(0, 6).join(', ')}`);
    }
    if (repairInvocation?.aborted) {
      if (!opts.json) log.warn('[standalone] lint auto-repair aborted by interrupt.');
      return 130;
    }

    const native = generateTasksFromSpecs(repoRoot, slug, { force: true });
    if (native.generated && !opts.json) log.ok(`refreshed native tasks.md (${native.taskCount} TDD task(s))`);

    currentResults = [];
    lintCode = runLint(slug, {
      repoRoot,
      json: false,
      quiet: Boolean(opts.json || opts.quiet),
      outResults: currentResults,
    });
  }
  if (opts.json) {
    lintCode = runLint(slug, { repoRoot, json: true });
  }
  return lintCode;
}
