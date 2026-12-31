import path from 'node:path';
import { exists, readText, writeText, walkFiles } from './fs.js';
import { changeDir } from './paths.js';

/**
 * Parse `- [ ] ACn: <description> (test: <path>)` acceptance criteria grouped by Requirement.
 */
export function parseSpecAcceptanceCriteria(specText) {
  const acs = [];
  const lines = String(specText ?? '').split(/\r?\n/);
  let currentReq = '';

  for (const line of lines) {
    const reqMatch = line.match(/^###\s+Requirement:\s*(.+?)\s*$/);
    if (reqMatch) {
      currentReq = reqMatch[1];
      continue;
    }
    const acMatch = line.match(/^\s*-\s*\[[ xX]\]\s*(AC\d+)\s*:\s*(.+)$/);
    if (!acMatch) continue;
    const testMatch = line.match(/\(test:\s*([^)]+?)\s*\)/i);
    acs.push({
      id: acMatch[1],
      requirement: currentReq,
      text: acMatch[2].replace(/\(test:.*$/i, '').trim(),
      testPath: testMatch ? testMatch[1].trim() : null,
    });
  }
  return acs;
}

// UI detection must be conservative: a false positive injects UI implementation tasks
// into non-UI (e.g. docs-only or backend) changes. Bare common words such as "Component"
// or "Visual" are NOT signals (architecture docs use them constantly); require either a
// UI-specific heading or an explicit UI-state / responsive-breakpoint phrase.
const UI_DESIGN_HEADING_RE = /^#{1,6}[ \t]+[^\n]*\b(?:UI\/UX|Visual|Responsive|Breakpoints?)\b/im;
const UI_DESIGN_PHRASE_RE = /\b(?:Loading\s+Skeleton|Empty\s+State|responsive\s+breakpoints?)\b/i;
const UI_SPEC_RE = /(Playwright|responsive\s+breakpoint|Empty,\s*Loading,\s*Error)/i;

function hasUiSurface(designText, specEntries) {
  if (designText && (UI_DESIGN_HEADING_RE.test(designText) || UI_DESIGN_PHRASE_RE.test(designText))) {
    return true;
  }
  return specEntries.some(({ content }) => UI_SPEC_RE.test(content));
}

/**
 * Compile `openspec/changes/<slug>/tasks.md` deterministically from spec ACs.
 * Idempotent: never overwrites an existing non-empty `tasks.md`.
 * Fails closed (`generated: false`) if no valid ACs exist in specs.
 */
export function generateTasksFromSpecs(repoRoot, slug, { force = false } = {}) {
  const cdir = changeDir(repoRoot, slug);
  const tasksPath = path.join(cdir, 'tasks.md');

  if (!force && exists(tasksPath) && readText(tasksPath).trim().length > 0) {
    return { generated: false, reason: 'already_exists', path: tasksPath };
  }

  const specsDir = path.join(cdir, 'specs');
  if (!exists(specsDir)) {
    return { generated: false, reason: 'no_specs', path: tasksPath };
  }

  const specFiles = walkFiles(specsDir).filter((f) => f.endsWith('spec.md'));
  const specEntries = specFiles.map((rel) => {
    const content = readText(path.join(specsDir, rel));
    return { rel: rel.replace(/\\/g, '/'), content, acs: parseSpecAcceptanceCriteria(content) };
  });

  const allAcs = specEntries.flatMap((e) => e.acs.map((ac) => ({ ...ac, specFile: e.rel })));
  if (allAcs.length === 0) {
    return { generated: false, reason: 'no_acs', path: tasksPath };
  }

  const designPath = path.join(cdir, 'design.md');
  const designText = exists(designPath) ? readText(designPath) : '';
  const uiTasksIncluded = hasUiSurface(designText, specEntries);

  const lines = [
    `# Tasks: ${slug}`,
    '',
    '> Auto-generated from capability specs (mutable during implementation: refine, split, or append TDD tasks as needed).',
    '> Follow strict task-level TDD loop (RED -> GREEN -> REFACTOR -> EVIDENCE).',
    '',
  ];

  let taskCount = 0;

  if (uiTasksIncluded) {
    lines.push('## 0. UI/UX Foundation & Component States (`design.md`)');
    lines.push('- [ ] 0.1 [UI/DESIGN] Establish design tokens, responsive layout containers, and theme styles');
    lines.push('- [ ] 0.2 [UI/COMPONENTS] Implement Empty, Loading, Error, and Success states with component render tests');
    lines.push('');
    taskCount += 2;
  }

  const groups = new Map();
  for (const ac of allAcs) {
    const key = `${ac.specFile}::${ac.requirement || 'General'}`;
    if (!groups.has(key)) {
      groups.set(key, { specFile: ac.specFile, requirement: ac.requirement || 'Capability Requirements', acs: [] });
    }
    groups.get(key).acs.push(ac);
  }

  let sectionNum = 1;
  for (const group of groups.values()) {
    lines.push(`## ${sectionNum}. ${group.requirement} (\`specs/${group.specFile}\`)`);
    const acIds = group.acs.map((ac) => ac.id);
    const testPaths = [...new Set(group.acs.map((ac) => ac.testPath).filter(Boolean))];
    const acSummary = acIds.join(', ');
    const testSummary = testPaths.length > 0
      ? `tests: ${testPaths.map((p) => `\`${p}\``).join(', ')}`
      : 'targeted tests';
    // One vertical-slice task per Requirement group. TDD red->green runs inside
    // this task (runner enforces red/green commit evidence); do not emit paired
    // [TEST]/[IMPL] micro-tasks that cause dual task lists and inflated counts.
    lines.push(`- [ ] ${sectionNum}.1 [SLICE] ${group.requirement}: satisfy ${acSummary} — ${testSummary} verify: ${testPaths.join(', ') || 'targeted tests'} -> PASS`);
    taskCount += 1;
    lines.push('');
    sectionNum += 1;
  }

  writeText(tasksPath, `${lines.join('\n').trimEnd()}\n`);
  return {
    generated: true,
    taskCount,
    acCount: allAcs.length,
    uiTasksIncluded,
    path: tasksPath,
  };
}
