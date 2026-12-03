/**
 * Formats assessment records into PR status summaries, comments, and labels (Specification §9.7)
 */

import { normalizeLanguage, DEFAULT_LANGUAGE, PR_COMMENT_MESSAGES } from '../lib/i18n.js';

export function renderCheckSummary(record) {
  const lvl = record.risk.level;
  const human = record.governance.implementation_review === 'ai+human' ? 'human-review-required' : 'auto-merge-eligible';
  const codes = (record.reason_codes || []).join(',') || 'NONE';
  return `[${record.verdict.toUpperCase()}] Level: ${lvl} | Mode: ${record.governance.workflow_mode} | Review: ${human} | Codes: ${codes}`;
}

export function renderPRComment(record, { language = DEFAULT_LANGUAGE } = {}) {
  const lang = normalizeLanguage(language) || DEFAULT_LANGUAGE;
  const msg = PR_COMMENT_MESSAGES[lang] || PR_COMMENT_MESSAGES[DEFAULT_LANGUAGE];
  const isEscalated = record.transition.direction === 'up';
  const lvl = record.risk.level;
  const fromLvl = record.transition.from_level || 'L1';
  const isHumanReview = record.governance.implementation_review === 'ai+human';
  const mode = record.governance.mode || (record.governance.workflow_mode === 'single-pr' ? 'supervised' : 'spec-first');

  // Prominent Governance Level & Action Highlight Banner
  let actionHighlight = '';
  if (isEscalated) {
    actionHighlight = msg.escalatedBanner(lvl, fromLvl);
  } else if (isHumanReview) {
    if ((lvl === 'L0' || lvl === 'L1') && mode === 'supervised') {
      actionHighlight = msg.supervisedSinglePrBanner(lvl);
    } else {
      actionHighlight = msg.highRiskBanner(lvl);
    }
  } else {
    actionHighlight = msg.autoEligibleBanner(lvl);
  }

  const title = isEscalated
    ? msg.escalatedTitle(fromLvl, lvl)
    : msg.defaultTitle(lvl);

  const reasonList = (record.reason_codes || []).map((c) => `- [${c}]`).join('\n') || msg.defaultReason;

  const evidenceItems = [];
  for (const vName of ['v1_intent', 'v2_security', 'v3_topology']) {
    const v = record.vectors[vName];
    if (v && v.evidence) {
      for (const e of v.evidence) {
        evidenceItems.push(`- [${e.signal.toUpperCase()}] ${e.summary}`);
      }
    }
  }

  const reviewQuestions = isHumanReview
    ? msg.reviewQuestionsHuman
    : msg.reviewQuestionsAuto;

  return `### ${title}

${actionHighlight}

${msg.tableHeader}
| :---: | :---: | :---: | :---: |
| **\`${lvl}\`** | \`${record.governance.workflow_mode}\` | \`${record.governance.implementation_review}\` | \`${(record.hash || '').slice(0, 12) || 'unpersisted'}\` |

${msg.evidenceHeader}
${evidenceItems.join('\n') || reasonList}

${reviewQuestions}
`;
}

export function renderLabels(record) {
  const labels = [`asdlc:${record.risk.level}`];
  if (record.governance.implementation_review === 'ai+human') {
    labels.push('asdlc:human-review-required');
  }
  if (record.transition.direction === 'up') {
    labels.push('asdlc:escalated');
  }
  return labels;
}
