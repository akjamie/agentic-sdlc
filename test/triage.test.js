import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PULL_REQUEST_THREADS_QUERY,
  extractAddressedThreadIds,
  isBotOrSelfAuthor,
  filterUnaddressedThreads,
  classifyReviewComment,
  isActionableAsdlcReviewComment,
  extractReferencedPaths,
  triagePullRequest,
  applySuggestionToLines,
  buildThreadResolutionPlan,
  checkAntiThrashingCircuitBreaker,
  computeReviewRound,
  REVIEW_ROUND_ANCHOR_RE,
} from '../src/lib/triage.js';

test('Tier 1 filtering: ignores resolved, commit-trailer-addressed, and bot threads; captures human COMMENTED reviews', () => {
  assert.match(PULL_REQUEST_THREADS_QUERY, /reviewThreads\(first: 100\)/);

  const commitMessages = ['fix(auth): handle edge case (ref: #PRRT_already_done)'];
  assert.deepEqual([...extractAddressedThreadIds(commitMessages)], ['PRRT_already_done']);
  assert.equal(isBotOrSelfAuthor('github-actions[bot]'), true);
  assert.equal(isBotOrSelfAuthor('asdlc-bot'), true);
  assert.equal(isBotOrSelfAuthor('alice-reviewer'), false);

  const threads = [
    {
      id: 'PRRT_resolved',
      isResolved: true,
      path: 'src/a.js',
      line: 10,
      comments: { nodes: [{ author: { login: 'alice' }, body: 'Fix this' }] },
    },
    {
      id: 'PRRT_already_done',
      isResolved: false,
      path: 'src/a.js',
      line: 12,
      comments: { nodes: [{ author: { login: 'alice' }, body: 'Fix edge case' }] },
    },
    {
      id: 'PRRT_bot_reply',
      isResolved: false,
      path: 'src/a.js',
      line: 15,
      comments: {
        nodes: [
          { author: { login: 'alice' }, body: 'Fix X' },
          { author: { login: 'asdlc-bot[bot]' }, body: 'Fixed X' },
        ],
      },
    },
    {
      id: 'PRRT_human_open',
      isResolved: false,
      path: 'src/auth.js',
      line: 42,
      comments: { nodes: [{ author: { login: 'bob-tl' }, body: 'Please add null check here' }] },
    },
  ];

  const unaddressed = filterUnaddressedThreads(threads, { commitMessages });
  assert.equal(unaddressed.length, 1);
  assert.equal(unaddressed[0].id, 'PRRT_human_open');
  assert.equal(unaddressed[0].latestAuthor, 'bob-tl');
});

test('Tier 2 classification: accurately classifies Categories A, B, C, D and enforces Conservative Intent Invariant on mixed signals', () => {
  // Category A: Explicit imperative
  const catA = classifyReviewComment('Please add a test for null user token');
  assert.equal(catA.category, 'A');
  assert.equal(catA.intent, 'ACTION_REQUIRED');
  assert.equal(catA.requiresCodeOrSpecEdit, true);

  // Conservative Intent Invariant: LGTM + action demand MUST NOT drop
  const mixed = classifyReviewComment('LGTM, but please fix the missing null check on line 18');
  assert.equal(mixed.category, 'A');
  assert.equal(mixed.intent, 'ACTION_REQUIRED');
  assert.equal(mixed.actionable, true);

  // Category B: Suggestion block
  const catB = classifyReviewComment('Use const here:\n```suggestion\nconst timeoutMs = 5000;\n```', { path: 'src/cfg.js', line: 3 });
  assert.equal(catB.category, 'B');
  assert.equal(catB.intent, 'SUGGESTION_BLOCK');
  assert.equal(catB.suggestedText, 'const timeoutMs = 5000;');

  // Category C: Informational question (zero code mutation)
  const catC = classifyReviewComment('Why did we choose SHA256 over HMAC here?');
  assert.equal(catC.category, 'C');
  assert.equal(catC.intent, 'INFORMATIONAL_QUESTION');
  assert.equal(catC.requiresCodeOrSpecEdit, false);

  // Category D: Non-actionable praise
  const catD = classifyReviewComment('Looks good to me!');
  assert.equal(catD.category, 'D');
  assert.equal(catD.intent, 'NON_ACTIONABLE');
  assert.equal(catD.actionable, false);
});

test('triagePullRequest: APPROVE asdlc review summary is not actionable; REQUEST_CHANGES is actionable', () => {
  const anchor = '<!-- asdlc:review-round:1 -->';
  const approveSummary = [
    anchor,
    '## 🤖 AI Implementation Review — `demo`',
    '> **Verdict**: ✅ APPROVE',
    '### 🔴 Blocking Findings (Introduced)',
    'None.',
    '### 🟢 Advisory Notes',
    '1. [Advisory]** Please fix the duplicated validator and update tests. Suggest handling error paths.',
  ].join('\n');
  const requestSummary = approveSummary.replace('✅ APPROVE', '❌ REQUEST_CHANGES');

  assert.equal(isActionableAsdlcReviewComment(approveSummary), false);
  assert.equal(isActionableAsdlcReviewComment(requestSummary), true);
  assert.equal(isActionableAsdlcReviewComment(`${anchor}\n### Blocking Findings\nNone.`), false);
  assert.equal(isActionableAsdlcReviewComment(`${anchor}\n### Blocking Findings\n- Missing null check in handler`), true);

  const prPayload = {
    issueComments: [{ id: 'IC_summary', author: { login: 'akjamie' }, body: approveSummary }],
    reviewThreads: [],
  };
  const triagedApprove = triagePullRequest(prPayload);
  assert.equal(triagedApprove.topComments.length, 0);
  assert.equal(triagedApprove.requiresFixCommit, false);
  assert.equal(triagedApprove.hasHumanFeedback, false);
  assert.equal(triagedApprove.advisoryFindings.length, 1);
  assert.equal(triagedApprove.advisoryFindings[0].severity, 'advisory');
  assert.match(triagedApprove.advisoryFindings[0].body, /duplicated validator/);
  assert.equal(triagedApprove.advisoryComments.length, 1);

  const triagedRequest = triagePullRequest({
    ...prPayload,
    issueComments: [{ id: 'IC_request', author: { login: 'akjamie' }, body: requestSummary }],
  });
  assert.equal(triagedRequest.topComments.length, 1);
  assert.equal(triagedRequest.topComments[0].classification.requiresCodeOrSpecEdit, true);
  assert.equal(triagedRequest.requiresFixCommit, true);
});

test('triagePullRequest: extracts Major and Advisory findings from APPROVE summary without auto-triggering', () => {
  const anchor = '<!-- asdlc:review-round:1 -->';
  const body = [
    anchor,
    '## AI Implementation Review — `demo`',
    '> **Verdict**: ✅ APPROVE',
    '### 🟡 Major Findings (Introduced)',
    '- **ID**: `R1-#1`',
    '  - **Location**: `.github/workflows/ci.yml`',
    '  - **Defect**: CI does not run the new package tests.',
    '  - **Action Required**: Extend CI to run `packages/bot`.',
    '### 🟢 Advisory Notes',
    '1. **[Advisory]** `decision.ts` fallback path is untested; consider asserting equality.',
    '2. **[Advisory]** remove the unused import in `decision.test.ts`.',
    '### ⚪ Tech Debt: Pre-existing Codebase Observations',
    '- **ID**: `DEBT-#1`',
    '  - **Defect**: pre-existing build order issue.',
  ].join('\n');
  const triage = triagePullRequest({
    issueComments: [{ id: 'IC_review', author: { login: 'akjamie' }, body }],
    reviewThreads: [],
  });
  assert.equal(triage.topComments.length, 0);
  assert.equal(triage.requiresFixCommit, false, 'APPROVE advisory findings must not auto-trigger fix loops');
  assert.equal(triage.advisoryFindings.length, 3);
  assert.deepEqual(triage.advisoryFindings.map((f) => f.severity), ['major', 'advisory', 'advisory']);
  assert.deepEqual(triage.advisoryFindings[0].paths, ['.github/workflows/ci.yml']);
  assert.match(triage.advisoryFindings[0].body, /R1-#1/);
  assert.match(triage.advisoryFindings[1].body, /fallback path is untested/);
  assert.doesNotMatch(triage.advisoryComments[0].body, /DEBT-#1/, 'pre-existing tech debt is not a PR fix target');
});

test('triagePullRequest: ignores structured asdlc:event self-acks without keyword filtering', () => {
  const triage = triagePullRequest({
    issueComments: [
      {
        id: 'IC_bot_ack',
        author: { login: 'akjamie' },
        body: '<!-- asdlc:event:fix-applied sha=397350e5 -->\nAddressed PR review findings (`IC_1`) in `397350e5` via goal-mode auto-fix loop (verified & pushed).',
      },
      {
        id: 'IC_human',
        author: { login: 'akjamie' },
        body: 'Addressed PR review findings earlier, please also fix the null check.',
      },
      {
        id: 'IC_human_quote',
        author: { login: 'reviewer' },
        body: '> <!-- asdlc:event:fix-applied sha=397350e5 -->\n> Addressed PR review findings\n\nPlease also fix the edge case.',
      },
    ],
    reviewThreads: [],
  });
  assert.equal(triage.topComments.length, 2);
  assert.deepEqual(triage.topComments.map((c) => c.id), ['IC_human', 'IC_human_quote']);
});

test('triagePullRequest: flags hasHumanFeedback even when reviewDecision is COMMENTED (never missed)', () => {
  const result = triagePullRequest({
    reviewDecision: 'COMMENTED',
    reviewThreads: {
      nodes: [
        {
          id: 'PRRT_1',
          isResolved: false,
          path: 'src/api.js',
          line: 20,
          comments: { nodes: [{ author: { login: 'reviewer1' }, body: 'Should throw 404 instead of 500' }] },
        },
        {
          id: 'PRRT_2',
          isResolved: false,
          path: 'src/api.js',
          line: 30,
          comments: { nodes: [{ author: { login: 'reviewer2' }, body: 'Nice approach!' }] },
        },
      ],
    },
  });

  assert.equal(result.hasHumanFeedback, true);
  assert.equal(result.requiresFixCommit, true);
  assert.equal(result.actionableThreads.length, 1);
  assert.equal(result.nonActionableThreads.length, 1);
});

test('Tier 3 resolution: applies Category B suggestion patch, builds GraphQL reply/resolve mutations, and leaves Category C unresolved', () => {
  const original = 'let timeout = 1000;\nexport default timeout;\n';
  const patched = applySuggestionToLines(original, { line: 1, suggestedText: 'const timeout = 5000;' });
  assert.equal(patched, 'const timeout = 5000;\nexport default timeout;\n');

  const planB = buildThreadResolutionPlan({
    id: 'PRRT_sugg_1',
    classification: { intent: 'SUGGESTION_BLOCK' },
  }, { commitSha: 'abcdef123456', summary: 'apply timeout suggestion' });
  assert.match(planB.commitMessage, /\(ref: #PRRT_sugg_1\)/);
  assert.equal(planB.action, 'reply_and_resolve');
  assert.equal(planB.shouldResolve, true);
  assert.match(planB.replyBody, /abcdef1/);

  const planC = buildThreadResolutionPlan({
    id: 'PRRT_q_1',
    classification: { intent: 'INFORMATIONAL_QUESTION' },
  }, { answerBody: 'SHA256 matches content-addressable storage requirements.' });
  assert.equal(planC.action, 'reply_only');
  assert.equal(planC.commitMessage, null);
  assert.equal(planC.shouldResolve, false);
  assert.match(planC.replyBody, /content-addressable/);
});

test('Anti-Thrashing Circuit Breaker: allows rounds 1-3 and trips cleanly on round 4 with human arbitration escalation', () => {
  const unresolved = [
    { id: 'PRRT_loop', path: 'src/service.js', line: 88, latestAuthor: 'lead', latestBody: 'Still failing concurrency check' },
  ];

  for (const round of [1, 2, 3]) {
    const res = checkAntiThrashingCircuitBreaker({ currentRound: round, maxRounds: 3, unresolvedThreads: unresolved, changeId: 'feat-auth', prNumber: 42 });
    assert.equal(res.tripped, false);
  }

  const tripped = checkAntiThrashingCircuitBreaker({ currentRound: 4, maxRounds: 3, unresolvedThreads: unresolved, changeId: 'feat-auth', prNumber: 42 });
  assert.equal(tripped.tripped, true);
  assert.equal(tripped.exitCode, 2);
  assert.equal(tripped.label, 'asdlc:needs-human-arbitration');
  assert.equal(tripped.status, 'PAUSED_NEEDS_HUMAN_ARBITRATION');
  assert.match(tripped.synthesisReport, /Anti-Thrashing Circuit Breaker Tripped/);
  assert.match(tripped.synthesisReport, /PRRT_loop/);
});

test('§6.2 Player != Referee: Disputed review thread cannot be auto-resolved by author agent', () => {
  const planDisputed = buildThreadResolutionPlan({
    id: 'PRRT_conflict_1',
    classification: { intent: 'ACTION_REQUIRED' },
  }, {
    disputed: true,
    specRef: 'specs/refund/spec.md#decision-2',
  });

  assert.equal(planDisputed.action, 'dispute');
  assert.equal(planDisputed.shouldResolve, false);
  assert.equal(planDisputed.disputed, true);
  assert.equal(planDisputed.escalationLabel, 'asdlc:needs-human-arbitration');
  assert.match(planDisputed.replyBody, /Spec Conflict: Per approved specification `specs\/refund\/spec\.md#decision-2`/);
});

test('§6.3 computeReviewRound: parses formal review anchors and falls back to commit trailer batches', () => {
  assert.match('<!-- asdlc:review-round:2 -->', REVIEW_ROUND_ANCHOR_RE);

  // 1. From anchor comment
  const roundFromAnchor = computeReviewRound({
    issueComments: [{ body: 'Review started <!-- asdlc:review-round:2 -->' }],
  });
  assert.equal(roundFromAnchor, 2);

  // 2. From commit trailer batches
  const roundFromCommits = computeReviewRound({
    commitMessages: [
      'fix(review): address item 1 (ref: #PRRT_1)',
      'fix(review): address item 2 (ref: #PRRT_2)',
    ],
  });
  assert.equal(roundFromCommits, 3);

  // 3. Clean default
  assert.equal(computeReviewRound(), 1);
});

test('WP2 applyGuard --from-pr: trips Anti-Thrashing Circuit Breaker with exitCode 2 when round > 3, and supports --resolve-thread / --dispute', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const { applyGuard } = await import('../src/commands/apply.js');

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-wp2-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  const cdir = path.join(repo, 'openspec', 'changes', 'fix-pr');
  fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
  fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'schema: agentic-repo-change\nlevel: L1\nstatus: ready_for_impl\n');
  fs.writeFileSync(path.join(cdir, 'tasks.md'), '- [x] 1.1 Done\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });

  const prContext = {
    reviewDecision: 'CHANGES_REQUESTED',
    issueComments: [{ body: '<!-- asdlc:review-round:4 -->' }],
    reviewThreads: [
      {
        id: 'PRRT_99',
        isResolved: false,
        path: 'src/app.js',
        line: 10,
        comments: { nodes: [{ author: { login: 'reviewer' }, body: 'Please fix null check' }] },
      },
    ],
  };

  let out = '';
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  try {
    process.stdout.write = (c) => { out += c; return true; };
    process.stderr.write = (c) => { out += c; return true; };
    const exitBreaker = applyGuard('fix-pr', {
      repoRoot: repo,
      protectedBranch: 'main',
      fromPr: '44',
      prContext,
      json: true,
    });
    assert.equal(exitBreaker, 2);
    const parsed = JSON.parse(out);
    assert.equal(parsed.circuitBreaker.tripped, true);
    assert.equal(parsed.circuitBreaker.label, 'asdlc:needs-human-arbitration');

    out = '';
    const exitDispute = applyGuard('fix-pr', {
      repoRoot: repo,
      protectedBranch: 'main',
      fromPr: '44',
      prContext,
      resolveThread: 'PRRT_99',
      dispute: 'Spec AC1 mandates null rejection',
      dryRun: true,
      json: true,
    });
    assert.equal(exitDispute, 0);
    const disputeJson = JSON.parse(out);
    assert.equal(disputeJson.resolutionPlan.shouldResolve, false);
    assert.equal(disputeJson.resolutionPlan.action, 'dispute');
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
});

test('applyGuard --from-pr triage is read-only: APPROVE summary does not trigger fix and does not mutate metadata', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const { applyGuard } = await import('../src/commands/apply.js');

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-frompr-readonly-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    const cdir = path.join(repo, 'openspec', 'changes', 'fix-pr');
    fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
    const meta = 'schema: agentic-repo-change\nlevel: L1\nworkflowMode: "single-pr"\nstatus: draft\n';
    fs.writeFileSync(path.join(cdir, '.openspec.yaml'), meta, 'utf8');
    fs.writeFileSync(path.join(cdir, 'tasks.md'), '- [x] 1.1 Done\n', 'utf8');
    fs.writeFileSync(path.join(cdir, '.agent-assess.json'), '{}\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });

    const approveSummary = [
      '<!-- asdlc:review-round:1 -->',
      '## AI Implementation Review',
      '> **Verdict**: ✅ APPROVE',
      '### 🔴 Blocking Findings (Introduced)',
      'None.',
    ].join('\n');
    const prContext = { issueComments: [{ id: 'IC_approve', author: { login: 'akjamie' }, body: approveSummary }], reviewThreads: [] };

    let out = '';
    const origOut = process.stdout.write;
    try {
      process.stdout.write = (c) => { out += c; return true; };
      const exitCode = applyGuard('fix-pr', {
        repoRoot: repo,
        protectedBranch: 'main',
        fromPr: '54',
        prContext,
        json: true,
      });
      assert.equal(exitCode, 0);
      const parsed = JSON.parse(out);
      assert.equal(parsed.triage.topComments.length, 0);
      assert.equal(parsed.triage.requiresFixCommit, false);
    } finally {
      process.stdout.write = origOut;
    }
    assert.equal(fs.readFileSync(path.join(cdir, '.openspec.yaml'), 'utf8'), meta);
    assert.equal(fs.existsSync(path.join(cdir, 'risk-history.jsonl')), false);
    assert.equal(fs.existsSync(path.join(cdir, 'risk-assessment.yaml')), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('applyGuard --from-pr: includeAdvisory exposes APPROVE advisory findings as fix targets', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const { applyGuard } = await import('../src/commands/apply.js');

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-frompr-advisory-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    const cdir = path.join(repo, 'openspec', 'changes', 'fix-pr');
    fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
    fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'schema: agentic-repo-change\nlevel: L1\nworkflowMode: "single-pr"\nstatus: draft\n', 'utf8');
    fs.writeFileSync(path.join(cdir, 'tasks.md'), '- [x] 1.1 Done\n', 'utf8');
    fs.writeFileSync(path.join(cdir, '.agent-assess.json'), '{}\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });

    const approveSummary = [
      '<!-- asdlc:review-round:1 -->',
      '## AI Implementation Review',
      '> **Verdict**: ✅ APPROVE',
      '### 🔴 Blocking Findings (Introduced)',
      'None.',
      '### 🟢 Advisory Notes',
      '1. **[Advisory]** remove the unused import in `decision.test.ts`.',
    ].join('\n');
    const prContext = {
      issueComments: [{ id: 'IC_approve', author: { login: 'akjamie' }, body: approveSummary }],
      reviewThreads: [],
    };

    const legacyOut = {};
    applyGuard('fix-pr', {
      repoRoot: repo,
      protectedBranch: 'main',
      fromPr: '54',
      prContext,
      quiet: true,
      _triageOut: legacyOut,
    });
    assert.equal(legacyOut.fixTargets.length, 0, 'legacy apply --from-pr still ignores APPROVE advisory notes');

    const fixOut = {};
    applyGuard('fix-pr', {
      repoRoot: repo,
      protectedBranch: 'main',
      fromPr: '54',
      prContext,
      quiet: true,
      includeAdvisory: true,
      _triageOut: fixOut,
    });
    assert.equal(fixOut.fixTargets.length, 1);
    assert.equal(fixOut.fixTargets[0].advisoryOnly, true);
    assert.match(fixOut.fixTargets[0].body, /remove the unused import/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('applyGuard --from-pr: defers advisory findings that reference out-of-Impact paths', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const { applyGuard } = await import('../src/commands/apply.js');

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-frompr-scope-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });
    const cdir = path.join(repo, 'openspec', 'changes', 'fix-pr');
    fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
    fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'schema: agentic-repo-change\nlevel: L1\nworkflowMode: "single-pr"\nstatus: draft\n', 'utf8');
    fs.writeFileSync(path.join(cdir, 'proposal.md'), '# Proposal\n\n## Impact\n\n```yaml\npaths:\n  - src/**\n```\n', 'utf8');
    fs.writeFileSync(path.join(cdir, 'tasks.md'), '- [x] 1.1 Done\n', 'utf8');
    fs.writeFileSync(path.join(cdir, '.agent-assess.json'), '{}\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });

    const approveSummary = [
      '<!-- asdlc:review-round:1 -->',
      '## AI Implementation Review',
      '> **Verdict**: ✅ APPROVE',
      '### 🔴 Blocking Findings (Introduced)',
      'None.',
      '### 🟡 Major Findings (Introduced)',
      '- **ID**: `R1-#1`',
      '  - **Location**: `.github/workflows/ci.yml`',
      '  - **Action Required**: extend the CI workflow to run the new tests.',
      '### 🟢 Advisory Notes',
      '1. **[Advisory]** improve error handling in `src/app.ts`.',
    ].join('\n');
    const prContext = {
      issueComments: [{ id: 'IC_approve', author: { login: 'akjamie' }, body: approveSummary }],
      reviewThreads: [],
    };

    const out = {};
    applyGuard('fix-pr', {
      repoRoot: repo,
      protectedBranch: 'main',
      fromPr: '54',
      prContext,
      quiet: true,
      includeAdvisory: true,
      _triageOut: out,
    });
    assert.equal(out.triage.advisoryFindings.length, 2);
    const major = out.triage.advisoryFindings.find((f) => f.severity === 'major');
    assert.deepEqual(major.outOfEnvelopePaths, ['.github/workflows/ci.yml']);
    assert.equal(major.fixable, false);
    assert.equal(out.deferredAdvisory.length, 1);
    assert.equal(out.fixTargets.length, 1);
    assert.match(out.fixTargets[0].body, /improve error handling in `src\/app\.ts`/);
    assert.doesNotMatch(out.fixTargets[0].body, /R1-#1/, 'out-of-envelope finding must not be sent to the fix agent');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('A0 applyGuard --from-pr: fails closed with PR_FETCH_FAILED on fetch error and FORGE_MUTATION_FAILED on resolve failure', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const { applyGuard } = await import('../src/commands/apply.js');
  const { createForgeAdapter } = await import('../src/lib/forge/index.js');

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-a0-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  const cdir = path.join(repo, 'openspec', 'changes', 'fix-pr');
  fs.mkdirSync(path.join(cdir, 'specs', 'core'), { recursive: true });
  fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'schema: agentic-repo-change\nlevel: L1\nstatus: ready_for_impl\n');
  fs.writeFileSync(path.join(cdir, 'tasks.md'), '- [x] 1.1 Done\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });

  const failingForge = createForgeAdapter({ platform: 'github', exec: () => ({ status: 1, stdout: '', stderr: 'boom' }) });

  assert.throws(
    () => applyGuard('fix-pr', { repoRoot: repo, protectedBranch: 'main', fromPr: '44', forge: failingForge, json: true }),
    (err) => err?.code === 'PR_FETCH_FAILED' && err.exitCode !== 0
  );

  assert.throws(
    () => applyGuard('fix-pr', {
      repoRoot: repo,
      protectedBranch: 'main',
      fromPr: '44',
      prContext: {
        reviewDecision: 'COMMENTED',
        reviewThreads: [{ id: 'PRRT_1', isResolved: false, comments: { nodes: [{ author: { login: 'r' }, body: 'fix this' }] } }],
      },
      forge: failingForge,
      resolveThread: 'PRRT_1',
      reply: 'done',
    }),
    (err) => err?.code === 'FORGE_MUTATION_FAILED' && err.exitCode !== 0
  );
});

test('extractReferencedPaths extracts repo-relative paths including markdown-wrapped dotfiles and skips bare filenames and URLs', () => {
  const paths = extractReferencedPaths([
    '- **Location**: `.github/workflows/ci.yml` (`quality` job)',
    'See **.github/dependabot.yml** and [packages/bot/src/decision.ts](https://example.com/a/b/c.js:12)',
    'Bare file `decision.ts` and `node_modules/pkg/index.js` should be skipped.',
  ].join('\n'));
  assert.deepEqual(paths, [
    '.github/dependabot.yml',
    '.github/workflows/ci.yml',
    'packages/bot/src/decision.ts',
  ]);
});

test('applyGuard --from-pr: partitions out-of-envelope advisory findings into deferredAdvisory', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const { applyGuard } = await import('../src/commands/apply.js');

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-fix-scope-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    const cdir = path.join(repo, 'openspec', 'changes', 'm2-bot-v1');
    fs.mkdirSync(path.join(cdir, 'specs', 'bot'), { recursive: true });
    fs.writeFileSync(path.join(cdir, '.openspec.yaml'), 'schema: agentic-repo-change\nlevel: L1\nworkflowMode: "single-pr"\nstatus: draft\n', 'utf8');
    fs.writeFileSync(path.join(cdir, 'tasks.md'), '- [x] 1.1 Done\n', 'utf8');
    fs.writeFileSync(path.join(cdir, '.agent-assess.json'), '{}\n', 'utf8');
    fs.writeFileSync(path.join(cdir, 'proposal.md'), [
      '# Change: m2-bot-v1',
      '',
      '## Impact',
      '',
      '```yaml',
      'paths:',
      '  - packages/bot/src/decision.ts',
      '  - packages/bot/test/decision.test.ts',
      '```',
      '',
    ].join('\n'), 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });

    const approveSummary = [
      '<!-- asdlc:review-round:1 -->',
      '## AI Implementation Review',
      '> **Verdict**: ✅ APPROVE',
      '### 🟡 Major Findings',
      '- **ID**: `R1-#1` - **Location**: `.github/workflows/ci.yml` (`quality` job) - **Defect**: add bot test step',
      '### 🟢 Advisory Notes',
      '1. **[Advisory]** remove unused import in `packages/bot/test/decision.test.ts`.',
    ].join('\n');

    const fixOut = {};
    applyGuard('m2-bot-v1', {
      repoRoot: repo,
      protectedBranch: 'main',
      fromPr: '60',
      prContext: {
        issueComments: [{ id: 'IC_60', author: { login: 'akjamie' }, body: approveSummary }],
        reviewThreads: [],
      },
      quiet: true,
      includeAdvisory: true,
      _triageOut: fixOut,
    });

    assert.equal(fixOut.deferredAdvisory.length, 1);
    assert.deepEqual(fixOut.deferredAdvisory[0].outOfEnvelopePaths, ['.github/workflows/ci.yml']);
    assert.equal(fixOut.fixTargets.length, 1);
    assert.match(fixOut.fixTargets[0].body, /remove unused import/);
    assert.doesNotMatch(fixOut.fixTargets[0].body, /ci\.yml/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('revertOutOfScopeFixPaths reverts modified and untracked files outside impactPaths and keeps in-envelope edits', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const { revertOutOfScopeFixPaths } = await import('../src/commands/apply.js');

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-revert-scope-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    fs.mkdirSync(path.join(repo, '.github', 'workflows'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'packages', 'bot', 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.github', 'workflows', 'ci.yml'), 'name: ci\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'packages', 'bot', 'src', 'decision.ts'), 'export const v = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
    const preFixHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

    // Simulate harness editing in-envelope file, modifying out-of-envelope workflow, and adding untracked out-of-envelope file
    fs.writeFileSync(path.join(repo, 'packages', 'bot', 'src', 'decision.ts'), 'export const v = 2;\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.github', 'workflows', 'ci.yml'), 'name: hacked\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.github', 'extra.yml'), 'extra: true\n', 'utf8');

    const reverted = revertOutOfScopeFixPaths({
      repoRoot: repo,
      preFixHead,
      impactPaths: ['packages/bot/src/decision.ts'],
    });
    assert.deepEqual(reverted.sort(), ['.github/extra.yml', '.github/workflows/ci.yml']);
    assert.equal(fs.readFileSync(path.join(repo, 'packages', 'bot', 'src', 'decision.ts'), 'utf8').replace(/\r\n/g, '\n'), 'export const v = 2;\n');
    assert.equal(fs.readFileSync(path.join(repo, '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/g, '\n'), 'name: ci\n');
    assert.equal(fs.existsSync(path.join(repo, '.github', 'extra.yml')), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('selectAutoRepairableVerifyFailures and buildVerifyRepairPrompt separate code failures from governance gates', async () => {
  const { selectAutoRepairableVerifyFailures, buildVerifyRepairPrompt } = await import('../src/commands/apply.js');

  const mixed = selectAutoRepairableVerifyFailures([
    { name: 'tasks-complete', status: 'pass', detail: 'ok' },
    { name: 'test-fidelity', status: 'fail', detail: 'vacuous mock test in decision.test.ts' },
    { name: 'scope-creep-guard', status: 'fail', detail: 'undeclared high-blast-radius file(s): .github/workflows/ci.yml' },
  ]);
  assert.deepEqual(mixed.repairable.map((r) => r.name), ['test-fidelity']);
  assert.deepEqual(mixed.nonRepairable.map((r) => r.name), ['scope-creep-guard']);

  const prompt = buildVerifyRepairPrompt({
    prRef: '60',
    prSlug: 'm2-bot-v1',
    failedChecks: mixed.repairable,
    impactPaths: ['packages/bot/src/decision.ts'],
  });
  assert.match(prompt, /test-fidelity: vacuous mock test/);
  assert.match(prompt, /Allowed Scope \(Impact envelope; strictly enforced\): packages\/bot\/src\/decision\.ts/);
  assert.match(prompt, /Do NOT create git commits/);
});

test('partitionAdvisoryByImpact matches package-relative paths against declared Impact.paths', async () => {
  const { partitionAdvisoryByImpact } = await import('../src/commands/apply/pr-fix-helpers.js');
  const triage = {
    advisoryFindings: [
      { commentId: 'IC_63', index: 1, severity: 'major', body: 'Add equivalence test for src/self-play.ts and src/index.ts', paths: ['src/self-play.ts', 'src/index.ts'] },
      { commentId: 'IC_63', index: 2, severity: 'advisory', body: 'Check .github/workflows/ci.yml', paths: ['.github/workflows/ci.yml'] },
    ],
    advisoryComments: [{ id: 'IC_63', author: 'reviewer' }],
  };
  const { deferredAdvisory, inScopeAdvisoryComments } = partitionAdvisoryByImpact({
    triage,
    impactPaths: ['packages/bot/src/index.ts', 'packages/bot/src/self-play.ts'],
  });
  assert.equal(inScopeAdvisoryComments.length, 1);
  assert.equal(inScopeAdvisoryComments[0].findings.length, 1);
  assert.equal(deferredAdvisory.length, 1);
  assert.deepEqual(deferredAdvisory[0].outOfEnvelopePaths, ['.github/workflows/ci.yml']);
});
