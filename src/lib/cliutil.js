import path from 'node:path';
import { resolveRepoRoot, openspecDir } from './paths.js';
import { exists, readText } from './fs.js';
import { readYaml } from './yaml.js';
import { fail } from './errors.js';

export function toChangeSlug(changeId) {
  return String(changeId)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function extractRequirementTerms(text) {
  const raw = String(text ?? '');
  const s = raw
    .replace(/\b[A-Za-z]{2,10}-\d+\b[:\s-]*/g, '')
    .toLowerCase()
    .replace(/\b(i\s+want\s+to\s+build|i\s+want\s+to\s+add|i\s+want\s+to|we\s+need\s+to|please\s+add|build|create|add|implement)\b/gi, '')
    .replace(/\b(a|an|the|of|for|with|in|on|to|and|by)\b/gi, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim();
  const asciiWords = s.split(/\s+/).filter(Boolean);
  return [...new Set(asciiWords)].slice(0, 6).join(' ');
}

const ISSUE_SLUG_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'these', 'those',
  'are', 'was', 'were', 'will', 'shall', 'should', 'must', 'can', 'could',
  'may', 'might', 'would', 'not', 'into', 'when', 'then', 'given', 'via',
  'per', 'to', 'of', 'in', 'on', 'by', 'is', 'be', 'been', 'being', 'as',
  'at', 'if', 'it', 'its', 'no', 'any', 'all', 'only', 'than', 'more',
  'less', 'etc', 'or', 'has', 'have', 'had', 'does', 'do', 'did', 'but',
  'add', 'adds', 'create', 'creates', 'implement', 'implements', 'update',
  'updates', 'fix', 'fixes', 'use', 'using', 'make', 'run', 'call', 'read',
  'write', 'check', 'ensure', 'allow', 'allows', 'new', 'also', 'just',
  'very', 'too', 'so', 'there', 'here', 'their', 'them', 'they', 'you',
  'your', 'our', 'we', 'he', 'she', 'his', 'her', 'own', 'out', 'up',
  'down', 'off', 'about', 'against', 'already', 'while', 'each', 'every',
  'some', 'such', 'other', 'others', 'however', 'within', 'without',
  'github', 'https', 'http', 'com', 'url', 'urls', 'labels', 'label',
  'description', 'issue', 'issues', 'comments', 'untrusted', 'external',
  'ticket', 'payload', 'requirement', 'requirements', 'background', 'scope',
  'acceptance', 'criteria', 'overview', 'summary', 'context', 'goal',
]);

function splitIdentifierWords(raw) {
  return String(raw ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map((w) => w.toLowerCase())
    .filter(Boolean);
}

function pushSlugWords(out, words, maxWords) {
  for (const word of words) {
    if (out.length >= maxWords) break;
    if (word.length < 2) continue;
    if (/\d/.test(word)) continue;
    if (ISSUE_SLUG_STOP_WORDS.has(word)) continue;
    if (out.includes(word)) continue;
    out.push(word);
  }
}

function isTechnicalSlugToken(token) {
  if (/[a-z][A-Z]/.test(token)) return true;           // camelCase: handNumber, validatePlay
  const uppers = (token.match(/[A-Z]/g) || []).length;
  if (uppers >= 2) return true;                        // PascalCase / ALLCAPS: HandState, JSON
  return token.length > 3 && token.includes('-');      // hyphenated domain terms: return-tribute
}

/**
 * Extract a deterministic English slug keyword string from issue title/body
 * content. Prefer inline-code identifiers and CamelCase/PascalCase technical
 * terms (HandState/applyHandAction/finishOrder), then fall back to ordinary
 * English prose words. Used when an issue title is CJK-only.
 */
function isDeferredPlaceholderContent(content) {
  return /^\s*External (?:Issue|Confluence) Reference:/im.test(String(content ?? ''));
}

export function extractIssueContentSlugKeywords(content, { maxWords = 4 } = {}) {
  const safeContent = isDeferredPlaceholderContent(content) ? '' : content;
  const cleaned = String(safeContent ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/?untrusted-external-ticket[^>]*>/g, ' ')
    .replace(/^\s*#\s*\[[A-Z]+-\d+\][^\n]*$/gm, ' ')
    .replace(/^\s*(?:-\s*)?(?:URL|Labels):[^\n]*$/gim, ' ')
    .replace(/^\s*##\s+Description\s*$/gim, ' ');

  const codeSpans = [...cleaned.matchAll(/`([^`\n]+)`/g)]
    .map((m) => m[1].trim())
    .filter((s) => /^[A-Za-z][A-Za-z0-9_-]*$/.test(s));
  const fromCode = [];
  for (const span of codeSpans) {
    pushSlugWords(fromCode, splitIdentifierWords(span), maxWords);
    if (fromCode.length >= maxWords) break;
  }
  if (fromCode.length >= 2) return fromCode.join('-');

  const technical = [];
  const ordinary = [];
  const tokenRe = /[A-Za-z][A-Za-z0-9_-]*/g;
  for (const m of cleaned.matchAll(tokenRe)) {
    const token = m[0];
    if (/\d/.test(token)) continue;
    const prev = cleaned[m.index - 1] || '';
    const next = cleaned[m.index + token.length] || '';
    if (prev === '/' || prev === '\\' || next === '/' || next === '\\') continue; // path segment
    if (ISSUE_SLUG_STOP_WORDS.has(token.toLowerCase())) continue;
    if (token.toLowerCase() === 'packages' || token.toLowerCase() === 'package') continue;
    const target = isTechnicalSlugToken(token) ? technical : ordinary;
    pushSlugWords(target, splitIdentifierWords(token), maxWords);
    if (technical.length >= maxWords) break;
  }
  if (technical.length > 0) return technical.slice(0, maxWords).join('-');
  if (fromCode.length > 0) return fromCode.join('-');
  return ordinary.slice(0, maxWords).join('-');
}

/**
 * Derive a change slug for an external issue: prefer a descriptive English title,
 * then extract English technical terms from the issue content for CJK-only titles,
 * and only finally fall back to the stable issue reference (e.g. issue-5).
 */
export function deriveIssueChangeSlug({ title = '', content = '', fallbackId = '', id = '' } = {}) {
  if (id) return toChangeSlug(id);
  const titleText = String(title ?? '').trim();
  const titleSlug = titleText ? deriveChangeSlug(titleText) : '';
  const titleIsDescriptive = Boolean(titleSlug)
    && !titleSlug.startsWith('change-')
    && titleSlug.replace(/[^a-z0-9]/g, '').length >= 3;
  if (titleIsDescriptive) return titleSlug;

  const scopeMatch = titleText.match(/^\[([A-Za-z][A-Za-z0-9_-]{0,15})\]/);
  const scope = scopeMatch ? toChangeSlug(scopeMatch[1]) : '';
  const contentKeywords = extractIssueContentSlugKeywords(content);
  if (contentKeywords) {
    const combined = scope && !contentKeywords.startsWith(`${scope}-`)
      ? `${scope}-${contentKeywords}`
      : contentKeywords;
    return combined.slice(0, 40).replace(/-+$/, '');
  }

  const fallback = fallbackId ? toChangeSlug(fallbackId) : '';
  if (fallback) return fallback.slice(0, 40).replace(/-+$/, '');
  if (titleSlug) return titleSlug.slice(0, 40).replace(/-+$/, '');
  return 'change';
}

export function deriveChangeSlug(input, opts = {}) {
  if (opts.id) return toChangeSlug(opts.id);
  const text = String(input ?? '').trim();
  if (!text) return 'change';

  const fallbackId = opts.fallbackId ? toChangeSlug(opts.fallbackId) : '';
  // Never derive a slug from raw issue URLs or refs; use the issue title (when
  // prefetched) or a stable issue-number fallback instead.
  const ghIssueUrl = text.match(/^https?:\/\/(?:[^/]+)\/([^/]+\/[^/]+)\/issues\/(\d+)(?:[/?#].*)?$/i);
  if (ghIssueUrl) return fallbackId || `issue-${ghIssueUrl[2]}`;
  const ghRepoIssue = text.match(/^([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)#(\d+)$/);
  if (ghRepoIssue) return fallbackId || `issue-${ghRepoIssue[2]}`;
  const ghShortIssue = text.match(/^(?:#|GH-)(\d+)$/i);
  if (ghShortIssue) return fallbackId || `issue-${ghShortIssue[1]}`;

  // If already a short alphanumeric ID or slug (e.g. TECH-1234 or rate-limiting) without spaces
  if (!text.includes(' ') && text.length <= 40 && /^[a-zA-Z0-9_-]+$/.test(text)) {
    return toChangeSlug(text);
  }

  // Extract ticket ID if present (e.g. "TECH-1234: i want to build...")
  const ticketMatch = text.match(/\b([A-Za-z]{2,10}-\d+)\b/);
  const ticket = ticketMatch ? ticketMatch[1].toLowerCase() : null;

  // Strip filler phrases and ticket prefix
  let cleaned = text
    .replace(/\b[A-Za-z]{2,10}-\d+\b[:\s-]*/g, '')
    .toLowerCase()
    .replace(/\b(i\s+want\s+to\s+build|i\s+want\s+to\s+add|i\s+want\s+to|we\s+need\s+to|please\s+add|build|create|add|implement)\b/gi, '')
    .replace(/\b(a|an|the|of|for|with|in|on|to|and|by)\b/gi, '')
    .trim();

  if (!cleaned) cleaned = text.toLowerCase();

  const asciiWords = cleaned
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .map((w) => w.replace(/^-+|-+$/g, ''))
    .filter((w) => /[a-z0-9]/.test(w));

  const words = [...new Set(asciiWords)].slice(0, 5);

  const keywords = words.join('-').replace(/^-+|-+$/g, '');
  // A CJK-only issue title with a short tag like "[M2]" is not a useful slug;
  // prefer the stable issue reference fallback when one is supplied.
  const hasDescriptiveKeywords = keywords.replace(/[^a-z0-9]/g, '').length >= 3;
  if (ticket && keywords) return `${ticket}-${keywords}`.slice(0, 40).replace(/-+$/, '');
  if (ticket) return ticket;
  if (keywords && (!fallbackId || hasDescriptiveKeywords)) return keywords.slice(0, 40).replace(/-+$/, '');
  if (fallbackId) return fallbackId.slice(0, 40).replace(/-+$/, '');
  const fallback = toChangeSlug(text).slice(0, 40).replace(/^-+|-+$/g, '');
  if (fallback) return fallback;

  // Non-ASCII fallback when no ASCII terms matched: generate deterministic slug from content hash
  const hash = Math.abs(text.split('').reduce((acc, c) => ((acc << 5) - acc) + c.charCodeAt(0), 0)).toString(36);
  return `change-${hash || Date.now().toString(36)}`;
}

export function requireRepo(opts = {}) {
  const repoRoot = resolveRepoRoot(opts);
  if (!exists(openspecDir(repoRoot))) {
    fail(`no OpenSpec project found at ${repoRoot}`, {
      code: 'NOT_INITIALIZED',
      hint: 'Run `asdlc init` first.',
    });
  }
  return repoRoot;
}

export function jsonOut(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

// Policy-as-code for the lint harness: severities live in the repo's
// openspec/config.yaml so a BU can tune policy without forking the tool.
export function readLintConfig(repoRoot) {
  const cfg = path.join(openspecDir(repoRoot), 'config.yaml');
  const empty = { rules: {}, version: null };
  if (!exists(cfg)) return empty;
  try {
    const parsed = readYaml(cfg) ?? {};
    const lint = parsed.lint ?? {};
    return {
      rules: typeof lint.rules === 'object' && lint.rules !== null ? lint.rules : {},
      version: typeof lint.version === 'string' ? lint.version : null,
    };
  } catch {
    return empty;
  }
}

/**
 * Detect whether CLI execution is happening inside an AI Coding Agent, CI, test runner,
 * or non-interactive piped runtime rather than a bare interactive human terminal.
 */
export function isAgentRuntime(opts = {}) {
  const {
    env = process.env,
    stdinIsTTY = Boolean(process.stdin?.isTTY),
    stdoutIsTTY = Boolean(process.stdout?.isTTY),
    agent = false,
    scaffoldOnly = false,
    guardOnly = false,
  } = opts;

  const explicitOverride = Boolean(agent || scaffoldOnly || guardOnly);
  const explicitAgentEnv = env.ASDLC_AGENT === '1' || env.ASDLC_AGENT === 'true';

  if (env.ASDLC_FORCE_INTERACTIVE_TERMINAL === '1') {
    return explicitOverride || explicitAgentEnv;
  }

  if (explicitOverride || explicitAgentEnv) return true;

  const hasDedicatedRuntimeEnv = Boolean(
    env.CLAUDECODE === '1'
    || env.CLAUDE_CODE_ENTRYPOINT
    || env.OPENCODE === '1'
    || env.OPENCODE_AGENT
    || env.OPENCODE_SESSION
    || env.CURSOR_AGENT === '1'
    || env.CI === 'true'
    || env.CI === '1'
    || env.GITHUB_ACTIONS === 'true'
    || env.NODE_TEST_CONTEXT
  );
  if (hasDedicatedRuntimeEnv) return true;

  return !stdinIsTTY || !stdoutIsTTY;
}

const AGENT_REQUIRED_HINTS = {
  new: {
    message: "'asdlc new' cannot complete standalone in a bare terminal — spec grilling and authoring require an AI Coding Agent.",
    hint: `Run '/asdlc-new "<requirement>"' inside your AI Agent (e.g. OpenCode, Claude Code, Antigravity, Cursor), or pass '--scaffold-only' to only scaffold the directory.`,
  },
  apply: {
    message: "'asdlc apply' cannot complete standalone in a bare terminal — the TDD implementation loop and PR comment fixes require an AI Coding Agent.",
    hint: "Run '/asdlc-apply <changeId>' (or prompt 'fix comments on PR #<N>') inside your AI Agent, or pass '--guard-only' to only check pre-implementation guards.",
  },
};

/**
 * Hard-block hybrid CLI commands when invoked directly in a bare interactive terminal
 * without an AI Agent runtime or explicit standalone flag.
 */
export function requireAgentRuntime(commandName, opts = {}) {
  if (isAgentRuntime(opts)) return true;

  const entry = AGENT_REQUIRED_HINTS[commandName] ?? {
    message: `'asdlc ${commandName}' requires an AI Coding Agent session and cannot run standalone in a bare terminal.`,
    hint: `Run '/asdlc-${commandName}' inside your AI Agent (e.g. OpenCode, Claude Code, Antigravity, Cursor).`,
  };

  fail(entry.message, {
    code: 'AGENT_RUNTIME_REQUIRED',
    hint: entry.hint,
  });
}
