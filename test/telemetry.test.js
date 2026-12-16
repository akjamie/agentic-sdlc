import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  recordEvent,
  readLocalEvents,
  getChangeIteration,
  writeGitHubStepSummary,
  computeGitHubPrMetrics,
  computeTeamMetrics,
  renderMetricsDashboard,
  renderMetricsReportMarkdown,
} from '../src/lib/telemetry.js';
import { stageImplementationChanges } from '../src/commands/pr.js';
import { archiveChange } from '../src/commands/archive.js';

const bin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'asdlc.js');

function setupTestRepo() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-telemetry-test-'));
  execFileSync('git', ['init', tmp], { stdio: 'ignore' });
  execFileSync('git', ['-C', tmp, 'config', 'user.name', 'test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', tmp, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', tmp, 'commit', '--allow-empty', '-m', 'root'], { stdio: 'ignore' });
  fs.mkdirSync(path.join(tmp, 'openspec', 'changes'), { recursive: true });
  return tmp;
}

test('telemetry recordEvent: writes valid JSONL and auto-creates .asdlc/.gitignore (fail-silent anti-leak)', () => {
  const repo = setupTestRepo();
  try {
    recordEvent('gate.evaluated', {
      stage: 'verify',
      gate: 'anti-test-weakening',
      status: 'fail',
      detail: 'test deleted: auth.test.js',
      change: 'feat-auth',
    }, { repoRoot: repo });

    const asdlcDir = path.join(repo, '.asdlc');
    const gitignorePath = path.join(asdlcDir, '.gitignore');
    const eventsFile = path.join(asdlcDir, 'events.jsonl');

    assert.equal(fs.existsSync(gitignorePath), true);
    assert.match(fs.readFileSync(gitignorePath, 'utf8'), /events\.jsonl/);

    assert.equal(fs.existsSync(eventsFile), true);
    const content = fs.readFileSync(eventsFile, 'utf8').trim();
    const ev = JSON.parse(content);
    assert.equal(ev.v, 1);
    assert.equal(ev.stage, 'verify');
    assert.equal(ev.type, 'gate.evaluated');
    assert.equal(ev.gate, 'anti-test-weakening');
    assert.equal(ev.status, 'fail');
    assert.equal(ev.change, 'feat-auth');
    assert.ok(ev.ts);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('telemetry recordEvent: strictly fail-silent contract under I/O errors or invalid paths', () => {
  // Should never throw regardless of invalid inputs
  assert.doesNotThrow(() => {
    recordEvent('test.event', {}, { repoRoot: null });
    recordEvent('test.event', {}, { repoRoot: undefined });
    recordEvent('test.event', {}, { repoRoot: '' });
    recordEvent('test.event', {}, { repoRoot: '\0invalid_path' });
  });
});

test('telemetry readLocalEvents & getChangeIteration: parses and derives iteration count', () => {
  const repo = setupTestRepo();
  try {
    assert.equal(getChangeIteration(repo, 'feat-x'), 1);

    recordEvent('gate.evaluated', { stage: 'verify', change: 'feat-x', gate: 'tests', status: 'fail' }, { repoRoot: repo });
    recordEvent('gate.verified', { stage: 'verify', change: 'feat-x', verdict: 'fail' }, { repoRoot: repo });
    assert.equal(getChangeIteration(repo, 'feat-x'), 2);

    recordEvent('gate.evaluated', { stage: 'verify', change: 'feat-x', gate: 'tests', status: 'pass' }, { repoRoot: repo });
    recordEvent('gate.verified', { stage: 'verify', change: 'feat-x', verdict: 'pass' }, { repoRoot: repo });
    assert.equal(getChangeIteration(repo, 'feat-x'), 3);

    // Filter by type
    const fails = readLocalEvents(repo, { change: 'feat-x', type: 'gate.evaluated' });
    assert.equal(fails.length, 2);

    // Corrupt lines are ignored without throwing
    const eventsFile = path.join(repo, '.asdlc', 'events.jsonl');
    fs.appendFileSync(eventsFile, 'NOT_JSON\n{"incomplete":\n', 'utf8');
    const safeRead = readLocalEvents(repo, { change: 'feat-x' });
    assert.equal(safeRead.length, 4);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('telemetry writeGitHubStepSummary: appends to GITHUB_STEP_SUMMARY or skips fail-silent when absent', () => {
  const tmpSummary = path.join(os.tmpdir(), `asdlc-summary-${Date.now()}.md`);
  const oldEnv = process.env.GITHUB_STEP_SUMMARY;
  try {
    delete process.env.GITHUB_STEP_SUMMARY;
    assert.doesNotThrow(() => writeGitHubStepSummary('### Test Summary'));

    process.env.GITHUB_STEP_SUMMARY = tmpSummary;
    writeGitHubStepSummary('### Test Summary 1');
    writeGitHubStepSummary('### Test Summary 2');

    assert.equal(fs.existsSync(tmpSummary), true);
    const text = fs.readFileSync(tmpSummary, 'utf8');
    assert.match(text, /### Test Summary 1/);
    assert.match(text, /### Test Summary 2/);
  } finally {
    if (oldEnv !== undefined) process.env.GITHUB_STEP_SUMMARY = oldEnv;
    else delete process.env.GITHUB_STEP_SUMMARY;
    if (fs.existsSync(tmpSummary)) fs.unlinkSync(tmpSummary);
  }
});

test('telemetry computeTeamMetrics & renderMetricsDashboard: aggregates archives and formats dashboard', () => {
  const repo = setupTestRepo();
  try {
    const archiveDir = path.join(repo, 'openspec', 'changes', 'archive');

    // Change 1: 2026-11-01-c1 (L1, 1 round pass)
    const c1 = path.join(archiveDir, '2026-11-01-c1');
    fs.mkdirSync(c1, { recursive: true });
    fs.writeFileSync(path.join(c1, '.openspec.yaml'), 'level: "L1"\n');
    fs.writeFileSync(path.join(c1, 'proposal.md'), '# Proposal\n');
    fs.writeFileSync(path.join(c1, 'review.md'), '# Review\n- approvedAt: "2026-11-01T10:00:00Z"\n## Verdict\nAPPROVE\n');

    // Change 2: 2026-11-10-c2 (L2, 2 rounds with 1 trailer)
    const c2 = path.join(archiveDir, '2026-11-10-c2');
    fs.mkdirSync(c2, { recursive: true });
    fs.writeFileSync(path.join(c2, '.openspec.yaml'), 'level: "L2"\n');
    fs.writeFileSync(path.join(c2, 'proposal.md'), '# Proposal\n');
    fs.writeFileSync(path.join(c2, 'review.md'), '# Review\n- approvedAt: "2026-11-10T12:00:00Z"\n(ref: #PRRT_123)\n## Verdict\nAPPROVE\n');

    // Change 3: 2026-11-15-c3 (L3, human escalated)
    const c3 = path.join(archiveDir, '2026-11-15-c3');
    fs.mkdirSync(c3, { recursive: true });
    fs.writeFileSync(path.join(c3, '.openspec.yaml'), 'level: "L3"\n');
    fs.writeFileSync(path.join(c3, 'proposal.md'), '# Proposal\n');
    fs.writeFileSync(path.join(c3, 'review.md'), '# Review\nlabel: asdlc:needs-human-arbitration\n## Verdict\nAPPROVE\n');

    // Record local friction events
    recordEvent('gate.evaluated', { stage: 'verify', gate: 'anti-test-weakening', status: 'fail', detail: 'deleted test', change: 'c1' }, { repoRoot: repo });
    recordEvent('gate.evaluated', { stage: 'verify', gate: 'anti-test-weakening', status: 'fail', detail: 'deleted test', change: 'c2' }, { repoRoot: repo });
    recordEvent('gate.evaluated', { stage: 'lint', gate: 'clarifications', status: 'fail', detail: 'open questions', change: 'c3' }, { repoRoot: repo });

    const metrics = computeTeamMetrics(repo, { days: 60 });
    assert.equal(metrics.totalTrackedChanges, 3);
    assert.equal(metrics.riskLevels.L1, 1);
    assert.equal(metrics.riskLevels.L2, 1);
    assert.equal(metrics.riskLevels.L3, 1);
    assert.equal(metrics.convergence.counts.r1, 1);
    assert.equal(metrics.convergence.counts.r2, 1);
    assert.equal(metrics.convergence.counts.escalated, 1);

    // Friction leaderboard
    assert.equal(metrics.frictionLeaderboard.length, 2);
    assert.equal(metrics.frictionLeaderboard[0].gate, 'anti-test-weakening');
    assert.equal(metrics.frictionLeaderboard[0].count, 2);

    // Empty archive edge case: r1Pct should be 0%, not 100%
    const emptyRepo = setupTestRepo();
    try {
      const emptyMetrics = computeTeamMetrics(emptyRepo, { days: 30 });
      assert.equal(emptyMetrics.totalTrackedChanges, 0);
      assert.equal(emptyMetrics.convergence.r1Pct, 0);
    } finally {
      fs.rmSync(emptyRepo, { recursive: true, force: true });
    }

    // Render dashboard
    const dashboard = renderMetricsDashboard(metrics);
    assert.match(dashboard, /ASDLC HARNESS OBSERVABILITY/);
    assert.match(dashboard, /Gate Friction Leaderboard/);
    assert.match(dashboard, /anti-test-weakening/);
    assert.match(dashboard, /Autonomous PR Convergence/);
    assert.match(dashboard, /Round 1 Pass/);
    assert.match(dashboard, /Risk Tier Breakdown/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('CLI: asdlc status --metrics renders dashboard and supports --json', () => {
  const repo = setupTestRepo();
  try {
    const textOut = execFileSync(process.execPath, [bin, 'status', '--metrics', '--repo-root', repo], { encoding: 'utf8' });
    assert.match(textOut, /ASDLC HARNESS OBSERVABILITY/);
    assert.match(textOut, /Gate Friction Leaderboard/);

    const jsonRaw = execFileSync(process.execPath, [bin, 'status', '--metrics', '--repo-root', repo, '--json'], { encoding: 'utf8' });
    const json = JSON.parse(jsonRaw);
    assert.equal(typeof json.totalTrackedChanges, 'number');
    assert.ok(json.riskLevels);
    assert.ok(json.convergence);
    assert.ok(Array.isArray(json.frictionLeaderboard));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('stageImplementationChanges: physical defense skips .asdlc/events.jsonl', () => {
  const repo = setupTestRepo();
  try {
    recordEvent('gate.evaluated', { stage: 'verify', gate: 'tests', status: 'fail' }, { repoRoot: repo });
    const eventsPath = path.join(repo, '.asdlc', 'events.jsonl');
    assert.equal(fs.existsSync(eventsPath), true);

    const stagedRes = stageImplementationChanges(repo);
    assert.ok(Array.isArray(stagedRes.staged));

    const status = execFileSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' });
    // events.jsonl must never be staged
    assert.doesNotMatch(status, /events\.jsonl/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('CLI lint and verify: record telemetry events and populate GITHUB_STEP_SUMMARY', () => {
  const repo = setupTestRepo();
  const summaryFile = path.join(repo, 'step-summary.md');
  const oldSummary = process.env.GITHUB_STEP_SUMMARY;
  process.env.GITHUB_STEP_SUMMARY = summaryFile;

  try {
    // 1. Scaffold a test change
    const changesDir = path.join(repo, 'openspec', 'changes', 'feat-sample');
    fs.mkdirSync(changesDir, { recursive: true });
    fs.writeFileSync(path.join(changesDir, '.openspec.yaml'), 'level: "L1"\nrequirement: "sample change"\n');

    // Run lint on incomplete change -> should record events and fail
    try {
      execFileSync(process.execPath, [bin, 'lint', 'feat-sample', '--repo-root', repo], { encoding: 'utf8', stdio: 'pipe' });
    } catch {
      // expected to exit 1
    }

    const events = readLocalEvents(repo, { change: 'feat-sample', stage: 'lint' });
    assert.ok(events.length > 0);
    const failEvents = events.filter((e) => e.type === 'gate.evaluated' && e.status === 'fail');
    assert.ok(failEvents.length > 0);

    // GITHUB_STEP_SUMMARY should contain the markdown table
    assert.equal(fs.existsSync(summaryFile), true);
    const summaryText = fs.readFileSync(summaryFile, 'utf8');
    assert.match(summaryText, /ASDLC Lint Results/);
    assert.match(summaryText, /Verdict:/);
  } finally {
    if (oldSummary !== undefined) process.env.GITHUB_STEP_SUMMARY = oldSummary;
    else delete process.env.GITHUB_STEP_SUMMARY;
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('telemetry events log size limit protection: trims file when exceeding 5MB', () => {
  const repo = setupTestRepo();
  try {
    const asdlcDir = path.join(repo, '.asdlc');
    fs.mkdirSync(asdlcDir, { recursive: true });
    const eventsFile = path.join(asdlcDir, 'events.jsonl');

    // Create a 6MB file with 3000 lines
    const dummyLine = JSON.stringify({ v: 1, type: 'dummy', payload: 'a'.repeat(2000) }) + '\n';
    const lines = [];
    for (let i = 0; i < 3000; i++) lines.push(dummyLine);
    fs.writeFileSync(eventsFile, lines.join(''), 'utf8');

    const beforeStat = fs.statSync(eventsFile);
    assert.ok(beforeStat.size > 5 * 1024 * 1024);

    // Recording an event triggers trimming
    recordEvent('trigger.trim', { stage: 'test' }, { repoRoot: repo });

    const afterContent = fs.readFileSync(eventsFile, 'utf8');
    const remainingLines = afterContent.split(/\r?\n/).filter(Boolean);
    // Should retain at most 2001 lines (2000 retained + 1 newly appended)
    assert.ok(remainingLines.length <= 2001);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('asdlc approve: records lifecycle.transition in Single-PR mode', () => {
  const repo = setupTestRepo();
  try {
    const cdir = path.join(repo, 'openspec', 'changes', 'doc-fix');
    fs.mkdirSync(cdir, { recursive: true });
    fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'level: "L0"\nstatus: "draft"\n');

    execFileSync(process.execPath, [bin, 'approve', 'doc-fix', '--repo-root', repo], { encoding: 'utf8' });

    const events = readLocalEvents(repo, { change: 'doc-fix', stage: 'approve' });
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'lifecycle.transition');
    assert.equal(events[0].toState, 'READY_FOR_IMPL');
    assert.equal(events[0].mode, 'single-pr');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('B2 Day-1 Baseline & --report export: renders repo-level baseline on 0-archive repos with non-evaluation disclaimer and exports provenance report', () => {
  const repo = setupTestRepo();
  try {
    // Seed an active in-flight change and a test-touching commit (0 archived changes)
    const cdir = path.join(repo, 'openspec', 'changes', 'active-feat');
    fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
    fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'level: "L1"\nstatus: "ready_for_impl"\n');
    fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'test', 'sample.test.js'), 'test("ok", () => {});\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'add active change and test'], { cwd: repo });

    const out = execFileSync(process.execPath, [bin, 'status', '--metrics', '--report', 'metrics-audit.md', '--repo-root', repo], { encoding: 'utf8' });
    assert.match(out, /Day-1 Repository Baseline/);
    assert.match(out, /Active In-Flight Changes\s*:\s*1/);
    assert.match(out, /Repo Test-File Touch Ratio\s*:\s*100%/);
    assert.match(out, /not for individual or team performance evaluation/);

    const reportText = fs.readFileSync(path.join(repo, 'metrics-audit.md'), 'utf8');
    assert.match(reportText, /# ASDLC Harness Observability Report/);
    assert.match(reportText, /Repo Test-File Touch Ratio: 100%/);
    assert.match(reportText, /not for individual or team performance evaluation/);

    // Also verify `asdlc verify --report` emits approval provenance
    fs.writeFileSync(path.join(cdir, 'proposal.md'), '## Why\nTest\n');
    fs.writeFileSync(path.join(cdir, 'tasks.md'), '- [x] 1.1 Done\n  - verify: `npm test` -> PASS\n');
    try {
      execFileSync(process.execPath, [bin, 'verify', 'active-feat', '--approved', '--skip-openspec', '--skip-external', '--report', 'verify-audit.md', '--repo-root', repo], { encoding: 'utf8', stdio: 'pipe' });
    } catch { /* verify may exit 1 on missing spec sections, report is still emitted */ }
    const verifyReport = fs.readFileSync(path.join(repo, 'verify-audit.md'), 'utf8');
    assert.match(verifyReport, /# ASDLC Verification Audit Report/);
    assert.match(verifyReport, /Approval Provenance\*\*: ci-flag \(--approved\)/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('telemetry: missing lead time renders N/A instead of 0m and archive syncs PR review rounds', () => {
  const repo = setupTestRepo();
  try {
    const cdir = path.join(repo, 'openspec', 'changes', 'restore-runtime-baseline');
    fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
    fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'level: "L3"\nstatus: "ready_for_impl"\n');
    fs.writeFileSync(path.join(cdir, 'proposal.md'), '# Restore Runtime Baseline\n');
    fs.writeFileSync(path.join(cdir, 'specs', 'core', 'spec.md'), '## ADDED Requirements\n### Requirement: R1\nSystem SHALL work.\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'seed change'], { cwd: repo });

    archiveChange('restore-runtime-baseline', {
      repoRoot: repo,
      openspec: false,
      graph: false,
      agents: false,
      fetchPrRounds: () => ({ reviewRounds: 3, escalated: false }),
    });

    const metrics = computeTeamMetrics(repo, { days: 30 });
    assert.equal(metrics.totalTrackedChanges, 1);
    assert.equal(metrics.convergence.counts.r3, 1);
    assert.equal(metrics.convergence.counts.r1, 0);
    assert.equal(metrics.convergence.r3Pct, 100);
    assert.equal(metrics.leadTime.specP50Min, null);
    assert.equal(metrics.leadTime.implP50Min, null);

    const dashboard = renderMetricsDashboard(metrics);
    assert.match(dashboard, /Round 3 Pass \(Converged Rd 3\)\s*:\s*100% \(1 PRs\)/);
    assert.match(dashboard, /Stage new -> approve \(Spec Phase\):\s*N\/A/);
    assert.match(dashboard, /Stage apply -> verify \(TDD Phase\):\s*N\/A/);

    const md = renderMetricsReportMarkdown(metrics);
    assert.match(md, /Spec Phase \(new -> approve\): N\/A/);
    assert.match(md, /TDD Phase \(apply -> verify\): N\/A/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('telemetry recordEvent: respects ASDLC_NO_TELEMETRY=1 and NODE_TEST_CONTEXT cwd isolation', () => {
  const repo = setupTestRepo();
  const prev = process.env.ASDLC_NO_TELEMETRY;
  process.env.ASDLC_NO_TELEMETRY = '1';
  try {
    recordEvent('gate.evaluated', { stage: 'verify', gate: 'test', status: 'fail' }, { repoRoot: repo });
    assert.equal(fs.existsSync(path.join(repo, '.asdlc', 'events.jsonl')), false);
  } finally {
    if (prev === undefined) delete process.env.ASDLC_NO_TELEMETRY;
    else process.env.ASDLC_NO_TELEMETRY = prev;
    fs.rmSync(repo, { recursive: true, force: true });
  }

  // NODE_TEST_CONTEXT is set by `node --test`: writing to process.cwd() must be skipped
  const cwdEvents = path.join(process.cwd(), '.asdlc', 'events.jsonl');
  const hadBefore = fs.existsSync(cwdEvents);
  const sizeBefore = hadBefore ? fs.statSync(cwdEvents).size : 0;
  recordEvent('gate.evaluated', { stage: 'verify', gate: 'cwd-guard', status: 'fail' }, { repoRoot: process.cwd() });
  if (hadBefore) {
    assert.equal(fs.statSync(cwdEvents).size, sizeBefore);
  } else {
    assert.equal(fs.existsSync(cwdEvents), false);
  }
});

test('computeTeamMetrics: de-localizes convergence and lead time from GitHub PR comments + reviews when archive is empty', () => {
  const repo = setupTestRepo();
  try {
    const now = Date.now();
    const iso = (minsAgo) => new Date(now - minsAgo * 60000).toISOString();
    const githubPrs = [
      {
        number: 1,
        title: 'impl(a): change a',
        state: 'MERGED',
        createdAt: iso(120),
        mergedAt: iso(60),
        labels: [{ name: 'asdlc:impl-review' }],
        comments: [
          { createdAt: iso(80), body: 'Thanks! The AI Implementation Review looks helpful.' },
        ],
        reviews: [{ submittedAt: iso(90), body: '<!-- asdlc:review-round:1 -->\n## 🤖 AI Implementation Review\n**Verdict**: ✅ APPROVE' }],
      },
      {
        number: 2,
        title: 'impl(b): change b',
        state: 'MERGED',
        createdAt: iso(200),
        mergedAt: iso(80),
        labels: [{ name: 'impl' }],
        comments: [{ createdAt: iso(100), body: '<!-- asdlc:review-round:2 -->\n## 🤖 AI Implementation Review\n**Verdict**: ✅ APPROVE' }],
        reviews: [{ submittedAt: iso(150), body: '<!-- asdlc:review-round:1 -->\n## 🤖 AI Implementation Review\n**Verdict**: 🔴 REQUEST_CHANGES' }],
      },
      {
        number: 3,
        title: 'impl(c): change c',
        state: 'OPEN',
        createdAt: iso(300),
        mergedAt: null,
        labels: [{ name: 'asdlc:impl-review' }, { name: 'asdlc:needs-human-arbitration' }],
        comments: [{ createdAt: iso(50), body: '<!-- asdlc:review-round:2 -->\n## 🤖 AI Implementation Review\n**Verdict**: 🔴 REQUEST_CHANGES' }],
        reviews: [],
      },
      {
        number: 4,
        title: 'impl(d): failing open PR',
        state: 'OPEN',
        createdAt: iso(90),
        mergedAt: null,
        labels: [{ name: 'asdlc:impl-review' }],
        comments: [],
        reviews: [{ submittedAt: iso(40), body: '<!-- asdlc:review-round:1 -->\n## 🤖 AI Implementation Review\n**Verdict**: 🔴 REQUEST_CHANGES' }],
      },
      {
        number: 5,
        title: 'spec(e): abandoned rejected PR',
        state: 'CLOSED',
        createdAt: iso(90),
        mergedAt: null,
        labels: [{ name: 'spec' }],
        comments: [{ createdAt: iso(40), body: '<!-- asdlc:review-round:1 -->\n## 🤖 AI Spec Review\n**Verdict**: 🔴 NEEDS_REVISION' }],
        reviews: [],
      },
      {
        number: 6,
        title: 'spec(f): unreviewed merged',
        state: 'MERGED',
        createdAt: iso(60),
        mergedAt: iso(30),
        labels: [{ name: 'spec' }],
        comments: [],
        reviews: [],
      },
      {
        number: 7,
        title: 'chore: unrelated bump',
        state: 'MERGED',
        createdAt: iso(60),
        mergedAt: iso(30),
        labels: [],
        comments: [],
        reviews: [],
      },
    ];

    const metrics = computeTeamMetrics(repo, { days: 30, githubPrs });
    assert.equal(metrics.totalTrackedChanges, 0);
    assert.ok(metrics.prMetrics);
    assert.equal(metrics.prMetrics.totalPrs, 6);
    assert.equal(metrics.prMetrics.mergedPrs, 3);
    assert.equal(metrics.prMetrics.reviewedPrs, 5);
    assert.equal(metrics.prMetrics.evaluatedCount, 3);
    assert.equal(metrics.prMetrics.aiReviewCoveragePct, 83);
    // PR #1 (with human prose comment) stays r1, PR #2 is r2, PR #3 (needs-human-arbitration label) is escalated;
    // PR #4 (OPEN failing) and PR #5 (CLOSED unmerged) do NOT inflate r1!
    assert.equal(metrics.convergence.counts.r1, 1);
    assert.equal(metrics.convergence.counts.r2, 1);
    assert.equal(metrics.convergence.counts.escalated, 1);
    assert.equal(metrics.convergence.r1Pct, 33);
    assert.equal(metrics.prMetrics.leadTimeP50Min, 60);
    assert.equal(metrics.prMetrics.leadTimeP90Min, 120);

    const dashboard = renderMetricsDashboard(metrics);
    assert.match(dashboard, /GitHub PRs \(6 PRs\)/);
    assert.match(dashboard, /AI Review Coverage\s*:\s*83% \(5\/6 PRs\)/);
    assert.match(dashboard, /PR Lead Time \(Create -> Merge\):\s*60m \/ 120m/);

    const md = renderMetricsReportMarkdown(metrics);
    assert.match(md, /## GitHub PR Telemetry/);
    assert.match(md, /AI Review Coverage: 83% \(5\/6 PRs\)/);

    // Partial archive (total = 1) should still prefer prMetrics when evaluatedCount (3) > total (1)
    const archDir = path.join(repo, 'openspec', 'changes', 'archive', '2026-12-01-old-change');
    fs.mkdirSync(archDir, { recursive: true });
    fs.writeFileSync(path.join(archDir, '.openspec.yaml'), 'level: L1\nreviewRounds: 1\n');
    const hybridMetrics = computeTeamMetrics(repo, { days: 30, githubPrs });
    assert.equal(hybridMetrics.totalTrackedChanges, 1);
    assert.equal(hybridMetrics.convergence.counts.r2, 1);
    assert.equal(hybridMetrics.convergence.counts.escalated, 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

