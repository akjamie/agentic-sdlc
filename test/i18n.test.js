import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { normalizeLanguage, validateLanguage, resolveLanguage, DEFAULT_LANGUAGE } from '../src/lib/i18n.js';
import { renderPRComment } from '../src/assess/render.js';

function makeGitRepo() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-i18n-test-'));
  execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmp, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: tmp, stdio: 'ignore' });
  execFileSync('git', ['branch', '-M', 'main'], { cwd: tmp, stdio: 'ignore' });
  return tmp;
}

test('i18n: normalizeLanguage and validateLanguage handle aliases and reject invalid values', () => {
  assert.equal(normalizeLanguage('en'), 'en');
  assert.equal(normalizeLanguage('en-US'), 'en');
  assert.equal(normalizeLanguage('zh'), 'zh-CN');
  assert.equal(normalizeLanguage('zh-CN'), 'zh-CN');
  assert.equal(normalizeLanguage('zh-Hans'), 'zh-CN');
  assert.equal(normalizeLanguage(''), null);
  assert.equal(normalizeLanguage('fr-FR'), null);

  assert.equal(validateLanguage(null), DEFAULT_LANGUAGE);
  assert.equal(validateLanguage('zh'), 'zh-CN');
  assert.throws(() => validateLanguage('klingon'), /Invalid language/);
});

test('i18n: resolveLanguage enforces 5-tier precedence (CLI > Env > Repo baseRef > Global > Default en)', () => {
  const repo = makeGitRepo();
  const tmpGlobalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asdlc-i18n-global-'));
  const globalCfgPath = path.join(tmpGlobalDir, 'config.yaml');
  const oldEnv = process.env.ASDLC_LANG;

  try {
    delete process.env.ASDLC_LANG;
    fs.writeFileSync(globalCfgPath, 'workflow_mode: supervised\n');
    fs.writeFileSync(path.join(repo, 'README.md'), '# Repo\n');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    // 5. Default -> 'en'
    assert.equal(resolveLanguage({ repoRoot: repo, customGlobalPath: globalCfgPath }), 'en');

    // 4. Global config -> 'zh-CN'
    fs.writeFileSync(globalCfgPath, 'language: zh-CN\n');
    assert.equal(resolveLanguage({ repoRoot: repo, customGlobalPath: globalCfgPath }), 'zh-CN');

    // 3. Repo policy on trusted baseRef overrides Global config
    fs.mkdirSync(path.join(repo, '.sdlc'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.sdlc', 'policy.yaml'), 'language: en\n');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'set repo policy en'], { cwd: repo, stdio: 'ignore' });
    assert.equal(resolveLanguage({ repoRoot: repo, baseRef: 'main', customGlobalPath: globalCfgPath }), 'en');

    // Branch tampering with policy.yaml cannot override baseRef='main'
    execFileSync('git', ['checkout', '-b', 'feat/tamper'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, '.sdlc', 'policy.yaml'), 'language: zh-CN\n');
    assert.equal(resolveLanguage({ repoRoot: repo, baseRef: 'main', customGlobalPath: globalCfgPath }), 'en');

    // 2. Env overrides Repo
    process.env.ASDLC_LANG = 'zh';
    assert.equal(resolveLanguage({ repoRoot: repo, baseRef: 'main', customGlobalPath: globalCfgPath }), 'zh-CN');

    // 1. CLI overrides Env
    assert.equal(resolveLanguage({ cliLang: 'en-US', repoRoot: repo, baseRef: 'main', customGlobalPath: globalCfgPath }), 'en');
  } finally {
    if (oldEnv !== undefined) process.env.ASDLC_LANG = oldEnv;
    else delete process.env.ASDLC_LANG;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(tmpGlobalDir, { recursive: true, force: true });
  }
});

test('i18n: renderPRComment defaults to English and preserves invariant anchors across locales', () => {
  const rec = {
    verdict: 'ok',
    hash: 'abcdef1234567890',
    risk: { level: 'L2', confidence: 'high' },
    governance: { workflow_mode: 'spec-first', implementation_review: 'ai+human', mode: 'spec-first' },
    transition: { direction: 'initial', from_level: null },
    reason_codes: ['HARD_API_CONTRACT'],
    vectors: {
      v1_intent: { evidence: [] },
      v2_security: { evidence: [] },
      v3_topology: { evidence: [{ signal: 'hard', summary: 'Touches Graphify hub' }] },
    },
  };

  const enComment = renderPRComment(rec);
  assert.match(enComment, /ASDLC Governance Assessment · Risk Level L2/);
  assert.match(enComment, /Auto-Merge DENIED/);
  assert.match(enComment, /Governance Level \| Workflow Mode \| Review Requirement \| Fingerprint/);
  assert.match(enComment, /Reviewer Checklist:/);
  assert.doesNotMatch(enComment, /[\u4e00-\u9fff]/); // Zero Chinese characters in English mode

  const zhComment = renderPRComment(rec, { language: 'zh-CN' });
  assert.match(zhComment, /ASdlc 治理评估报告 · 风险等级 L2/);
  assert.match(zhComment, /Auto-Merge DENIED/); // Invariant machine anchor preserved
  assert.match(zhComment, /最终治理等级 \(Level\)/);
  assert.match(zhComment, /评审人请确认：/);
});
