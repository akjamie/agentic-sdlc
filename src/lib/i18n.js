import { loadPolicy } from './policy.js';
import { loadGlobalConfig, GLOBAL_CONFIG_FILE } from './config.js';
import { fail } from './errors.js';

export const VALID_LANGUAGES = ['en', 'zh-CN'];
export const DEFAULT_LANGUAGE = 'en';

/**
 * Normalizes common locale aliases to supported canonical tags ('en' | 'zh-CN').
 * Returns null if input is empty or unrecognized.
 */
export function normalizeLanguage(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim().toLowerCase();
  if (!s) return null;
  if (s === 'en' || s === 'en-us' || s === 'en-gb' || s === 'english') return 'en';
  if (s === 'zh' || s === 'zh-cn' || s === 'zh-hans' || s === 'zh-sg' || s === 'chinese') return 'zh-CN';
  return null;
}

/**
 * Validates an explicit language setting, failing closed on unsupported values.
 */
export function validateLanguage(raw) {
  if (!raw) return DEFAULT_LANGUAGE;
  const norm = normalizeLanguage(raw);
  if (!norm) {
    fail(`Invalid language '${raw}'. Allowed languages: en, zh-CN`, {
      code: 'INVALID_LANGUAGE',
      hint: "Choose 'en' (default) or 'zh-CN' (alias: 'zh').",
    });
  }
  return norm;
}

/**
 * Resolves effective output/authoring language across the 5-tier precedence chain:
 * CLI (--lang) > Env (ASDLC_LANG) > Repo (.sdlc/policy.yaml) > Global (~/.asdlc/config.yaml) > Default ('en').
 */
export function resolveLanguage({
  cliLang = null,
  envLang = null,
  repoPolicy = null,
  repoRoot = null,
  globalConfig = null,
  baseRef = null,
  customGlobalPath = null,
} = {}) {
  if (cliLang) return validateLanguage(cliLang);

  const envVal = envLang || process.env.ASDLC_LANG;
  if (envVal) return validateLanguage(envVal);

  let repoLang = repoPolicy?.language ?? null;
  if (!repoLang && repoRoot) {
    try {
      const pol = loadPolicy(repoRoot, { baseRef });
      if (pol?.language) repoLang = pol.language;
    } catch {
      // ignore policy read error, fall through to global/default
    }
  }
  if (repoLang) return validateLanguage(repoLang);

  const globalCfg = globalConfig || loadGlobalConfig(customGlobalPath || GLOBAL_CONFIG_FILE);
  const globalLang = globalCfg?.language ?? globalCfg?.ui?.language ?? null;
  if (globalLang) return validateLanguage(globalLang);

  return DEFAULT_LANGUAGE;
}

export const PR_COMMENT_MESSAGES = {
  en: {
    escalatedBanner: (lvl, fromLvl) =>
      `> ⚠️ **[Governance Action: Escalated in Implementation · Human Sign-Off Required]**\n> 🎯 **Final Governance Level**: \`${lvl}\` (escalated in-place from \`${fromLvl}\`)\n> 🚨 **Flow Enforcement**: Single-PR flow preserved, **Auto-Merge DENIED** — requires human Tech Lead approval before merge.`,
    supervisedSinglePrBanner: (lvl) =>
      `> 🛡️ **[Governance Action: Supervised Single-PR Mode · Human Merge Confirmation Required]**\n> 🎯 **Final Governance Level**: \`${lvl}\`\n> 📋 **Flow Enforcement**: Fast-track Single-PR preserved, **Auto-Merge DENIED** — AI review complete; human engineer/Lead confirmation required to merge.`,
    highRiskBanner: (lvl) =>
      `> 🛑 **[Governance Action: High-Risk Change · Human Sign-Off Required]**\n> 🎯 **Final Governance Level**: \`${lvl}\`\n> 🚨 **Flow Enforcement**: **Auto-Merge DENIED** — requires human Tech Lead approval before merge.`,
    autoEligibleBanner: (lvl) =>
      `> ⚡ **[Governance Action: Low-Risk Change · Auto-Merge Eligible]**\n> 🎯 **Final Governance Level**: \`${lvl}\`\n> 🚀 **Flow Enforcement**: Once CI gates and automated tests pass, the change is **eligible for auto-merge** without human blocking.`,
    escalatedTitle: (fromLvl, lvl) => `⚠️ Human Review Required · Risk Level ${fromLvl} → ${lvl} (Escalated)`,
    defaultTitle: (lvl) => `🛡️ ASDLC Governance Assessment · Risk Level ${lvl}`,
    defaultReason: '- Bounded local change; no hard rules triggered',
    tableHeader: '| Governance Level | Workflow Mode | Review Requirement | Fingerprint |',
    evidenceHeader: '**📋 Assessment Rationale & Evidence:**',
    reviewQuestionsHuman:
      '**Reviewer Checklist:**\n- Behavior and code changes align with the approved intent\n- Unresolved questions and potential downstream impacts are covered\n',
    reviewQuestionsAuto:
      '**Automated Verdict:**\n- Eligible for auto-merge; no additional human Lead approval required.\n',
  },
  'zh-CN': {
    escalatedBanner: (lvl, fromLvl) =>
      `> ⚠️ **【治理动作：实施阶段升级 · 必须人工终审】**\n> 🎯 **最终治理等级**：\`${lvl}\`（由 \`${fromLvl}\` 原地升级）\n> 🚨 **流转执行**：保持单 PR 流水线，**自动合并已关闭 (Auto-Merge DENIED)**，必须由人类 Lead 审核批准后方可合入。`,
    supervisedSinglePrBanner: (lvl) =>
      `> 🛡️ **【治理动作：受控单 PR 模式 (Supervised) · 需人工确认合入】**\n> 🎯 **最终治理等级**：\`${lvl}\`\n> 📋 **流转执行**：保留单 PR 敏捷流转，**自动合并已关闭 (Auto-Merge DENIED)**，AI 评审已完成，需由人类工程师/Lead 确认合入。`,
    highRiskBanner: (lvl) =>
      `> 🛑 **【治理动作：高风险改动 · 必须人工终审】**\n> 🎯 **最终治理等级**：\`${lvl}\`\n> 🚨 **流转执行**：**自动合并已关闭 (Auto-Merge DENIED)**，必须由人类 Lead 审核批准后方可合入主干。`,
    autoEligibleBanner: (lvl) =>
      `> ⚡ **【治理动作：低风险改动 · AI 自动合入 (Auto-Merge Eligible)】**\n> 🎯 **最终治理等级**：\`${lvl}\`\n> 🚀 **流转执行**：CI 门禁与自动化测试全绿后，**系统将自动 Approve 并执行合并**，无需人工审批阻断。`,
    escalatedTitle: (fromLvl, lvl) => `⚠️ 需要人工评审 · 风险等级 ${fromLvl} → ${lvl}（升级）`,
    defaultTitle: (lvl) => `🛡️ ASdlc 治理评估报告 · 风险等级 ${lvl}`,
    defaultReason: '- 局部封闭改动，未触发硬规则',
    tableHeader: '| 最终治理等级 (Level) | 工作流模式 (Workflow) | 实施评审要求 (Review) | 记录指纹 (Fingerprint) |',
    evidenceHeader: '**📋 评估理由与依据：**',
    reviewQuestionsHuman:
      '**评审人请确认：**\n- 行为与代码变化是否与已批准意图一致\n- 确认未解项与潜在外部影响已被充分覆盖\n',
    reviewQuestionsAuto:
      '**自动化判定：**\n- 满足自动合并条件，无需额外人工 Lead 审批。\n',
  },
};
