import { PULL_REQUEST_THREADS_QUERY } from './forge/github.js';

export { PULL_REQUEST_THREADS_QUERY };

const DEFAULT_AGENT_LOGINS = [
  'asdlc-bot',
  'asdlc-bot[bot]',
  'github-actions',
  'github-actions[bot]',
  'dependabot[bot]',
];

const THREAD_TRAILER_RE = /\bref:\s*#([A-Za-z0-9_=-]+)/g;
export const REVIEW_ROUND_ANCHOR_RE = /<!--\s*asdlc:review-round:(\d+)\s*-->/i;
export const ASDLC_EVENT_ANCHOR_RE = /^\s*<!--\s*asdlc:event:[a-z0-9_-]+(?:\s[^>]*)?-->/i;
const SUGGESTION_BLOCK_RE = /```suggestion\r?\n([\s\S]*?)```/;

const ACTION_IMPERATIVE_RE = /\b(please|fix|add|remove|delete|rename|change|update|handle|refactor|avoid|should|must|need to|needs to|missing|bug|error|broken|fail|invalid|nullable|null check|throw|catch|test)\b/i;
const MIXED_SIGNAL_RE = /\b(lgtm|looks good|nice|great|good)\b.*\b(but|however|except|though|although|nit|please)\b/i;
const QUESTION_RE = /(\?|\b(why|how|what if|could you explain|can you explain|what does|is this|are we|should this)\b)/i;
const PRAISE_ONLY_RE = /^(?:lgtm|looks good(?: to me)?|nice(?: work| approach| job)?|good(?: job| catch| work)?|great|awesome|ship it|\+1|👍|🎉|🚀|✅)[!.\s]*$/i;

/**
 * Computes the current PR review round (1..maxRounds) according to §6.3.
 * Counts formal hidden review anchors <!-- asdlc:review-round:N -->,
 * or derives round from past commit batches containing `(ref: #PRRT_...)` trailers.
 */
export function computeReviewRound({ issueComments = [], commitMessages = [], reviews = [] } = {}) {
  let maxAnchorRound = 1;
  let foundAnchor = false;

  const allTexts = [
    ...issueComments.map((c) => (typeof c === 'string' ? c : c?.body || '')),
    ...reviews.map((r) => (typeof r === 'string' ? r : r?.body || '')),
  ];

  for (const text of allTexts) {
    const m = String(text).match(REVIEW_ROUND_ANCHOR_RE);
    if (m) {
      foundAnchor = true;
      const num = parseInt(m[1], 10);
      if (num > maxAnchorRound) maxAnchorRound = num;
    }
  }

  if (foundAnchor) {
    return maxAnchorRound;
  }

  let fixCommits = 0;
  for (const msg of commitMessages) {
    if (/\bref:\s*#([A-Za-z0-9_=-]+)/.test(String(msg))) {
      fixCommits += 1;
    }
  }

  return fixCommits + 1;
}

/**
 * Extracts review thread IDs already resolved via commit trailers (`ref: #<threadId>`).
 */
export function extractAddressedThreadIds(commitMessages = []) {
  const ids = new Set();
  for (const msg of commitMessages) {
    if (!msg) continue;
    for (const match of String(msg).matchAll(THREAD_TRAILER_RE)) {
      ids.add(match[1]);
    }
  }
  return ids;
}

/**
 * Returns true if the comment author is an automated bot or self-agent account.
 */
export function isBotOrSelfAuthor(login, { agentLogins = DEFAULT_AGENT_LOGINS } = {}) {
  if (!login) return true;
  const norm = String(login).trim().toLowerCase();
  if (norm.endsWith('[bot]')) return true;
  return agentLogins.some((a) => String(a).toLowerCase() === norm);
}

/**
 * Tier 1 Ingestion Filter:
 * Selects unresolved threads not already referenced in commit trailers whose latest comment
 * was authored by a human reviewer (never bots/self, preventing infinite loops).
 */
export function filterUnaddressedThreads(threads = [], { commitMessages = [], agentLogins = DEFAULT_AGENT_LOGINS } = {}) {
  const addressedIds = extractAddressedThreadIds(commitMessages);
  const candidates = [];

  for (const thread of threads) {
    if (!thread || thread.isResolved === true) continue;
    if (thread.id && addressedIds.has(thread.id)) continue;

    const nodes = thread.comments?.nodes || thread.comments || [];
    if (!Array.isArray(nodes) || nodes.length === 0) continue;

    const latestComment = nodes[nodes.length - 1];
    const authorLogin = latestComment?.author?.login ?? latestComment?.author ?? '';
    if (isBotOrSelfAuthor(authorLogin, { agentLogins })) continue;

    candidates.push({
      ...thread,
      latestComment,
      latestBody: String(latestComment?.body ?? ''),
      latestAuthor: authorLogin,
    });
  }

  return candidates;
}

/**
 * Tier 2 4-Way Semantic Intent Classifier:
 * - Category B: SUGGESTION_BLOCK (GitHub ```suggestion``` block)
 * - Category A: ACTION_REQUIRED (imperative demand, defect, or conservative mixed-signal fallback)
 * - Category C: INFORMATIONAL_QUESTION (architectural/rationale inquiry; zero code mutation)
 * - Category D: NON_ACTIONABLE (pure praise / acknowledgment)
 */
export function classifyReviewComment(body, { path = null, line = null } = {}) {
  const text = String(body ?? '').trim();

  // Category B: Native suggestion diff block
  const suggMatch = text.match(SUGGESTION_BLOCK_RE);
  if (suggMatch) {
    return {
      category: 'B',
      intent: 'SUGGESTION_BLOCK',
      actionable: true,
      requiresCodeOrSpecEdit: true,
      suggestedText: suggMatch[1].replace(/\r\n/g, '\n').replace(/\n$/, ''),
      path,
      line,
      body: text,
    };
  }

  // Category A: Mixed-signal conservative guard ("LGTM, but fix X") or explicit action imperative
  if (MIXED_SIGNAL_RE.test(text) || ACTION_IMPERATIVE_RE.test(text)) {
    return {
      category: 'A',
      intent: 'ACTION_REQUIRED',
      actionable: true,
      requiresCodeOrSpecEdit: true,
      suggestedText: null,
      path,
      line,
      body: text,
    };
  }

  // Category D: Pure non-actionable praise
  if (!text || PRAISE_ONLY_RE.test(text)) {
    return {
      category: 'D',
      intent: 'NON_ACTIONABLE',
      actionable: false,
      requiresCodeOrSpecEdit: false,
      suggestedText: null,
      path,
      line,
      body: text,
    };
  }

  // Category C: Informational rationale question
  if (QUESTION_RE.test(text)) {
    return {
      category: 'C',
      intent: 'INFORMATIONAL_QUESTION',
      actionable: true,
      requiresCodeOrSpecEdit: false,
      suggestedText: null,
      path,
      line,
      body: text,
    };
  }

  // Conservative Intent Invariant: ambiguous unmatched text defaults to ACTION_REQUIRED
  return {
    category: 'A',
    intent: 'ACTION_REQUIRED',
    actionable: true,
    requiresCodeOrSpecEdit: true,
    suggestedText: null,
    path,
    line,
    body: text,
  };
}

const ASdlc_REVIEW_VERDICT_RE = /\bVerdict\b[*_`]*\s*[:：]\s*[^\n\r]*?\b(APPROVE|REQUEST_CHANGES|NEEDS_REVISION)\b/i;

function hasBlockingFindingsContent(body) {
  const m = String(body ?? '').match(/(?:^|\n)#{1,6}[^\n]*Blocking Findings[^\n]*\n([\s\S]*?)(?=\n#{1,6}\s|\n---\s*$|$)/i);
  if (!m) return false;
  const content = m[1]
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^[-*]?\s*(none|n\/a|no blocking findings?)[.!]?$/i.test(line))
    .join(' ')
    .trim();
  return content.length > 0;
}

/**
 * Determines whether a structured `asdlc:review-round` summary comment is
 * actionable feedback. APPROVE summaries contain advisory headings and often
 * words like "Blocking Findings (Introduced) / None"; those must NOT trigger an
 * automatic code-fix loop.
 */
export function isActionableAsdlcReviewComment(body) {
  const text = String(body ?? '');
  if (!REVIEW_ROUND_ANCHOR_RE.test(text)) return false;
  const verdictMatch = text.match(ASdlc_REVIEW_VERDICT_RE);
  const verdict = verdictMatch ? verdictMatch[1].toUpperCase() : null;
  const blocking = hasBlockingFindingsContent(text);
  if (verdict === 'APPROVE') return blocking;
  if (verdict === 'REQUEST_CHANGES' || verdict === 'NEEDS_REVISION') return true;
  return blocking;
}

/**
 * Extracts repo-relative file paths explicitly referenced in review text
 * (requires at least one directory separator so bare filenames like `decision.ts`
 * are not mistaken for a repo path).
 */
export function extractReferencedPaths(text) {
  const cleaned = String(text ?? '')
    .replace(/`/g, ' ')
    .replace(/\bhttps?:\/\/[^\s)]+/gi, ' ');
  const found = new Set();
  const re = /(?:^|[\s("'“\[*:])((?:\.?[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,12})/g;
  let match;
  while ((match = re.exec(cleaned)) !== null) {
    const p = match[1]
      .replace(/^\.\//, '')
      .replace(/^\/+/, '')
      .replace(/[),.;:]+$/, '');
    if (!p.includes('/')) continue;
    if (/^(?:node_modules|https?:)\//i.test(p)) continue;
    found.add(p);
  }
  return [...found].sort();
}

/**
 * Extracts non-blocking Major/Advisory findings from a structured asdlc review
 * summary (APPROVE verdict with advisory notes). These findings are intentionally
 * NOT part of `topComments`/`requiresFixCommit` (so APPROVE never auto-triggers a
 * fix loop), but explicit `asdlc fix <PR>` can surface and address them.
 */
function extractStructuredAdvisoryFindings(body) {
  const text = String(body ?? '');
  if (!REVIEW_ROUND_ANCHOR_RE.test(text)) return [];
  const lines = text.split(/\r?\n/);
  const findings = [];

  const collectSection = (headingRe, defaultSeverity) => {
    const start = lines.findIndex((line) => headingRe.test(line));
    if (start < 0) return;
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i += 1) {
      if (/^#{1,6}\s+/.test(lines[i]) || /^---\s*$/.test(lines[i])) {
        end = i;
        break;
      }
    }
    const section = lines.slice(start + 1, end).map((l) => l.trim()).filter(Boolean);
    if (section.length === 0) return;
    if (section.every((l) => /^[-*]?\s*(none|n\/a|no\s+.*findings?)[.!]?$/i.test(l))) return;
    const isItemStart = (line) => /^[-*]\s+\*\*ID\*\*\s*:/i.test(line)
      || /^\d+\.\s+/.test(line)
      || /^[-*]\s+\*\*\[(?:advisory|major|blocker|suggestion)/i.test(line);
    const rawItems = [];
    let current = null;
    for (const line of section) {
      if (isItemStart(line)) {
        if (current) rawItems.push(current);
        current = [line];
      } else if (current) {
        current.push(line);
      } else {
        current = [line];
      }
    }
    if (current) rawItems.push(current);
    for (const itemLines of rawItems) {
      const itemText = itemLines.join('\n').trim();
      if (!itemText) continue;
      const severity = /\[advisory\]/i.test(itemText) ? 'advisory' : defaultSeverity;
      findings.push({ severity, body: itemText });
    }
  };

  collectSection(/^#{1,6}\s+.*Major Findings/i, 'major');
  collectSection(/^#{1,6}\s+.*Advisory Notes/i, 'advisory');
  return findings;
}

/**
 * Evaluates a full Pull Request payload through Tier 1 filtering + Tier 2 classification.
 * Captures actionable feedback regardless of whether reviewDecision is COMMENTED or CHANGES_REQUESTED.
 */
export function triagePullRequest(prPayload = {}, { commitMessages = [], agentLogins = DEFAULT_AGENT_LOGINS, maxRounds = 3 } = {}) {
  const threads = prPayload.reviewThreads?.nodes || prPayload.reviewThreads || [];
  const unaddressed = filterUnaddressedThreads(threads, { commitMessages, agentLogins });

  const actionableThreads = [];
  const suggestionThreads = [];
  const questionThreads = [];
  const nonActionableThreads = [];

  for (const thread of unaddressed) {
    const classification = classifyReviewComment(thread.latestBody, {
      path: thread.path || null,
      line: thread.line ?? thread.originalLine ?? null,
    });
    const item = { ...thread, classification };
    if (classification.intent === 'SUGGESTION_BLOCK') {
      suggestionThreads.push(item);
    } else if (classification.intent === 'ACTION_REQUIRED') {
      actionableThreads.push(item);
    } else if (classification.intent === 'INFORMATIONAL_QUESTION') {
      questionThreads.push(item);
    } else {
      nonActionableThreads.push(item);
    }
  }

  // Also triage top-level issue/PR discussion comments if provided
  const addressedIds = extractAddressedThreadIds(commitMessages);
  const topComments = [];
  const advisoryFindings = [];
  const advisoryComments = [];
  for (const c of (prPayload.issueComments || [])) {
    if (c.id && addressedIds.has(String(c.id))) continue;
    const body = String(c.body || '');
    if (ASDLC_EVENT_ANCHOR_RE.test(body)) continue;
    const login = c?.author?.login ?? c?.author ?? '';
    if (REVIEW_ROUND_ANCHOR_RE.test(body)) {
      // Structured asdlc review summaries are classified strictly by their
      // verdict/blocking findings, never by generic prose keyword heuristics.
      if (!isActionableAsdlcReviewComment(body)) {
        const findings = extractStructuredAdvisoryFindings(body);
        if (findings.length > 0) {
          const annotatedFindings = findings.map((f, idx) => ({
            index: idx + 1,
            severity: f.severity,
            body: f.body,
            paths: extractReferencedPaths(f.body),
          }));
          const formatted = annotatedFindings
            .map((f) => `${f.index}. [${f.severity}] ${f.body}`)
            .join('\n\n');
          advisoryFindings.push(...annotatedFindings.map((f) => ({
            commentId: c.id,
            index: f.index,
            severity: f.severity,
            body: f.body,
            paths: f.paths,
          })));
          advisoryComments.push({
            id: c.id,
            author: login,
            body: formatted,
            isIssueComment: true,
            advisoryOnly: true,
            findings: annotatedFindings,
            classification: {
              category: 'A',
              intent: 'ACTION_REQUIRED',
              actionable: true,
              requiresCodeOrSpecEdit: true,
              suggestedText: null,
              path: null,
              line: null,
              body: formatted,
            },
          });
        }
        continue;
      }
      topComments.push({
        id: c.id,
        author: login,
        body,
        isIssueComment: true,
        classification: {
          category: 'A',
          intent: 'ACTION_REQUIRED',
          actionable: true,
          requiresCodeOrSpecEdit: true,
          suggestedText: null,
          path: null,
          line: null,
          body,
        },
      });
      continue;
    }
    if (isBotOrSelfAuthor(login, { agentLogins })) continue;
    const cls = classifyReviewComment(body);
    if (cls.actionable) {
      topComments.push({ id: c.id, author: login, body, isIssueComment: true, classification: cls });
    }
  }

  const reviewDecision = prPayload.reviewDecision || null;
  const round = computeReviewRound({
    issueComments: prPayload.issueComments || [],
    commitMessages,
    reviews: prPayload.reviews || [],
  });

  const hasHumanFeedback = reviewDecision === 'CHANGES_REQUESTED'
    || actionableThreads.length > 0
    || suggestionThreads.length > 0
    || questionThreads.length > 0
    || topComments.some((c) => c.classification.requiresCodeOrSpecEdit);

  return {
    reviewDecision,
    round,
    maxRounds,
    unaddressedCount: unaddressed.length,
    actionableThreads,
    suggestionThreads,
    questionThreads,
    nonActionableThreads,
    topComments,
    advisoryFindings,
    advisoryComments,
    hasHumanFeedback,
    requiresFixCommit: actionableThreads.length > 0 || suggestionThreads.length > 0 || topComments.some((c) => c.classification.requiresCodeOrSpecEdit),
  };
}

/**
 * Applies a Category B GitHub suggestion block to file contents cleanly in memory.
 * Lines are 1-indexed inclusive.
 */
export function applySuggestionToLines(fileContent, { startLine = null, endLine = null, line = null, suggestedText = '' } = {}) {
  const normalized = String(fileContent ?? '').replace(/\r\n/g, '\n');
  const hadTrailingNewline = normalized.endsWith('\n');
  const lines = normalized.split('\n');
  if (hadTrailingNewline) lines.pop();

  const start = Number(startLine ?? line ?? 1);
  const end = Number(endLine ?? line ?? start);
  const replacementLines = String(suggestedText ?? '').replace(/\r\n/g, '\n').split('\n');

  if (start < 1 || end < start || start > lines.length) {
    throw new Error(`Invalid suggestion line range [${start}, ${end}] for file with ${lines.length} lines`);
  }

  const updated = [
    ...lines.slice(0, start - 1),
    ...replacementLines,
    ...lines.slice(end),
  ];

  return updated.join('\n') + (hadTrailingNewline ? '\n' : '');
}

/**
 * Tier 3 Resolution Plan:
 * Generates platform-agnostic resolution intent (commit trailer, reply body, resolve/dispute decision).
 * Platform adapters (GitHubAdapter, GitLabAdapter, etc.) execute the actual API mutations.
 */
export function buildThreadResolutionPlan(triagedThread, { commitSha = null, summary = '', answerBody = null, disputed = false, specRef = null } = {}) {
  const intent = triagedThread?.classification?.intent;
  const threadId = triagedThread.id;

  // §6.2 Player != Referee: An Author Agent is strictly forbidden from auto-resolving disputed feedback
  if (disputed) {
    const specCitation = specRef ? `Per approved specification \`${specRef}\`` : 'Per approved specification';
    const replyBody = answerBody || `Spec Conflict: ${specCitation}, requested change contradicts approved design. Escalated for human review.`;
    return {
      threadId,
      action: 'dispute',
      commitMessage: null,
      replyBody,
      shouldResolve: false,
      disputed: true,
      escalationLabel: 'asdlc:needs-human-arbitration',
    };
  }

  if (intent === 'INFORMATIONAL_QUESTION') {
    const replyBody = answerBody || summary || 'Answered in technical explanation above.';
    return {
      threadId,
      action: 'reply_only',
      commitMessage: null,
      replyBody,
      shouldResolve: false,
      disputed: false,
      escalationLabel: null,
    };
  }

  const shortSha = commitSha ? String(commitSha).slice(0, 7) : 'HEAD';
  const cleanSummary = summary || 'address PR review feedback';
  const commitMessage = `fix(review): ${cleanSummary} (ref: #${threadId})`;
  const replyBody = `Resolved in commit \`${shortSha}\`: ${cleanSummary}`;

  return {
    threadId,
    action: 'reply_and_resolve',
    commitMessage,
    replyBody,
    shouldResolve: true,
    disputed: false,
    escalationLabel: null,
  };
}

/**
 * Enforces the Anti-Thrashing 3-Round Circuit Breaker:
 * If unresolved feedback persists beyond `maxRounds` (default: 3), halts automated mutation,
 * produces a structured synthesis report for Human Tech Lead adjudication, and attaches `asdlc:needs-human-arbitration`.
 */
export function checkAntiThrashingCircuitBreaker({
  currentRound = 1,
  maxRounds = 3,
  unresolvedThreads = [],
  changeId = 'unknown',
  prNumber = null,
} = {}) {
  if (currentRound <= maxRounds || unresolvedThreads.length === 0) {
    return {
      tripped: false,
      currentRound,
      maxRounds,
      remainingCount: unresolvedThreads.length,
    };
  }

  const prLabel = prNumber ? `PR #${prNumber}` : 'Active PR';
  const bullets = unresolvedThreads.map((t, idx) => {
    const loc = t.path ? `\`${t.path}${t.line ? `:${t.line}` : ''}\`` : 'General thread';
    const bodySnippet = String(t.latestBody ?? t.body ?? '').replace(/\s+/g, ' ').slice(0, 140);
    return `${idx + 1}. **${loc}** (thread \`${t.id || 'n/a'}\`, @${t.latestAuthor || 'reviewer'}): "${bodySnippet}"`;
  });

  const synthesisReport = [
    `## Escalation: Anti-Thrashing Circuit Breaker Tripped (${changeId})`,
    '',
    `- **PR**: ${prLabel}`,
    `- **Automated Rounds Attempted**: ${maxRounds} (Round ${currentRound} exceeded cap)`,
    `- **Status**: \`PAUSED_NEEDS_HUMAN_ARBITRATION\``,
    `- **Label Applied**: \`asdlc:needs-human-arbitration\``,
    '',
    '### Remaining Unresolved Review Threads',
    ...bullets,
    '',
    '> Automated edits have paused to prevent infinite feedback loops. Please review the remaining items above and post your adjudication.',
    '',
  ].join('\n');

  return {
    tripped: true,
    exitCode: 2,
    label: 'asdlc:needs-human-arbitration',
    status: 'PAUSED_NEEDS_HUMAN_ARBITRATION',
    currentRound,
    maxRounds,
    synthesisReport,
  };
}
