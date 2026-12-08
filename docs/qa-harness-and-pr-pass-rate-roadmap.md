# ADR & Roadmap: Minimalist Quality Harness & Anti-Overfitting Strategy
# Agentic SDLC 质量左移架构决议：反过拟合与极简实证路线

**Status:** Final Architectural Decision (PE & Tech Lead Approved)  
**Author:** Tech Lead & Principal Engineer  
**Baseline Version:** `v1.17.0`（已包含 PR #80 Review 锚点同步、PR #81 三大静态左移门禁、PR #82 GitHub PR 指标去本地化）  
**Related Documents:** [`docs/architecture.md`](./architecture.md), [`docs/spec-format.md`](./spec-format.md), [`docs/operating-model.md`](./operating-model.md)

---

## 1. 背景与核心矛盾 (Context & The Overfitting Trap)

在三仓 29 个真实 ASDLC PR（首轮一次通过率 **9.1%**，2/22）及本仓 PR #81、#82 的复盘后，`v1.17.0` 已经落地了兜底性的确定性静态门禁（`test-fidelity`、`spec-symbol-grounding`、`scope-creep-guard`）与去本地化的 `asdlc status --metrics`。

随后专家组提出了包含 7 套新机制（H1–H7：增量覆盖率、微变异探针、黄金语料库、AC 注释锚点、AST 调用链守卫、Speclint R9 负向词正则、`--resolve-thread` 强制改测试、ODC 缺陷标签 + `.sdlc/preflight.json` 收据机制）的重型扩展草案。

经过 PE & Tech Lead 实证推演，我们做出明确架构止损决议：**全面冻结新增静态正则门禁，砍掉 H1–H7 中 85% 的规则堆砌，转向“极简确定性底线 + 推送前异视角实证预审”。**

---

## 2. 为什么要砍掉重型规则草案？（两大硬核工程依据）

### 依据一：静态规则无法检出真正的深层运行时缺陷（低效且失焦）
拿最近 3 个真实的 Round 1 阻断级缺陷做对照检验：
1. `rag-chatbot#27`：`self.is_enabled`（Python 绑定方法对象恒为 `True`）漏写调用括号 `()`；
2. `agentic-sdlc#81`：`git status --porcelain` 返回未跟踪目录 `tests/`，导致 `readFileSync` 抛出 `EISDIR`；
3. `agentic-sdlc#82`：`gh pr list --limit 100` 在 76 个历史 PR 的真实仓库上 `8000ms` 超时（`ETIMEDOUT`），且把失败的 `OPEN` PR 计入 `Round 1 Pass`。

**结论**：哪怕写上千行代码把 H1（75% LCOV 行覆盖率）、H4（`# AC1` 注释锚点 + grep 调用点）、H5（R9 负向词正则）、H6（强制改测试文件）、H7（ODC 贴标签）全部做完，**上述 3 个真 Bug 一个都抓不出来**。真正抓出它们的，全部是**独立上下文的 Reviewer 阅读 Diff 后随手执行的 5 秒钟真实边界探针（Empirical Probe）**。

### 依据二：表面语法门禁必然诱导 Agent“应试过拟合”（Goodhart's Law）
LLM 是典型的 **Reward Hacker（面向门禁刷分）**。当门禁检查的是“表面语法特征”而非“语义正确性”时，Agent 会用最低成本糊弄规则，反而污染代码库：

| 被否决/冻结的提案 | 诱导出的 Agent 过拟合（刷分）行为 | 最终架构裁决 |
| :--- | :--- | :---: |
| **H5: `speclint` R9 负向关键词正则** | 为命中 `WHEN` 中的 `invalid\|empty\|timeout` 正则词，在每个 Spec 机械塞入“输入为空报错”的八股文 Scenario 与凑数单测，稀释真实业务重点。 | **❌ 砍掉** |
| **H4a: `[AC1]` 测试注释锚点检查** | Agent 在测试文件头部写一行 `// AC1, AC2, AC3` 注释即可 100% 绿灯过关，纯形式主义噪音。 | **❌ 砍掉** |
| **H6: L2/L3 强制每次修评论必改测试** | Round 2 遇到“删死代码、回滚误改配置、修日志/类型”时，逼迫 Agent 在测试里硬塞 `assert True` 等垃圾断言来凑文件修改。 | **❌ 砍掉** |
| **H1b: `diff-canary` 正则源码微变异** | 跨语言正则改代码在 Python/Go 极易触发缩进或编译报错（非 0 退出被假判为“变异体被杀死”），制造伪安全感。 | **❌ 砍掉** |
| **H1a / H3 / H4b / H7 / `.sdlc/preflight.json`** | 过度工程化：引入多语言覆盖率驱动适配、样本维护负担、收据状态机与 ODC 贴标签仪式，违背 *The Bitter Lesson* 与零复杂度原则。 | **⏸️ 全面冻结** |

---

## 3. 核准执行的极简方案（总改动 < 40 LOC，零过拟合）

遵循 **“确定性 CLI 兜底红线（已在 `v1.17.0` 完成），语义与边界交给独立上下文实证”** 的原则，仅保留 **2 项** 真正改变交付质量的极简改进：

### 动作 1：`asdlc-pr` 单点归属的宿主独立 Subagent 实证预审（零 CLI 状态膨胀）
- **定位与不变量（Player ≠ Referee Invariant）**：本地预审仅是**帮作者在 `git push` 前消灭低级错误的本地 advisory 质检助手**——其输出**严禁作为远端评审的输入、收据或豁免依据**，绝不替代远端 GitHub PR 上的正式 `asdlc-impl-review`。
- **执行协议（由 `asdlc-pr` 单点归属，避免与 `asdlc-apply` 重复执行两次）**：
  1. 本地 `asdlc verify <ID>` 全绿后，在支持 Subagent 的宿主（Claude Code / Antigravity / OpenCode）中，开 PR 前由 `asdlc-pr` 派生 **1 个全新上下文的 Subagent**（L0 纯文档变更或同会话已跑过则跳过；无 Subagent 能力的纯 CLI 环境直接静默跳过）；
  2. 只喂给它无菌事实（`proposal.md` + `specs/**/spec.md` + 主干 `REVIEW.md` + `git diff <targetBranch>` + `git status --porcelain -uall` 未跟踪新文件），不喂编码会话历史；
  3. 要求预审 Subagent 不仅静态看代码，还须针对新增逻辑执行 1～2 个边界实证探针——**所有探针严禁向工作区写文件（仅限无副作用命令或在 `os.tmpdir()` 临时副本中运行）**，防止污染待提交工作区；
  4. 若发现 Blocking 缺陷，当场退回主会话在本地 TDD 修好后再执行 `asdlc pr` 推送。

### 动作 2：修复 `src/commands/pr.js` 的 `git push` 静默失败吞错（约 10 行）
- **问题**：当前 `src/commands/pr.js:288-292` 在 `git push` 失败时仅打印 `log.warn` 并继续往下尝试创建 PR（原本是为兼容无 remote 的离线测试）。
- **修复**：当检测到仓库配置了真实 `remoteInfo`（即确实在向远端推分支建 PR）且 `git push` 失败时，直接 `fail()` 非 0 退出中止后续建单；仅在无 `origin` 远端的纯本地/离线场景保留降级提示。

---

## 4. 验证与演进节奏 (Data-First Observation Window)

1. **静态门禁封顶**：以 `v1.17.0` 作为静态规则上限，不再凭主观猜测叠加正则门禁。
2. **落地上述 2 项极简改进**后，让 `rag-chatbot`、`rag-chatbot-ui`、`rag-chatbot-doc-preprocess` 升级并在真实业务开发中跑满 **10 个新 PR**。
3. **用数据说话**：直接通过 `asdlc status --metrics` 观察 GitHub PR 的真实 `Round 1 Pass Rate` 是否从 **9.1%** 达到 **55%+ 的待验证目标假设**，以及哪些真实缺陷仍在逃逸——只有当真实数据证明某类确定性事实高频重复出现且能用 100% 零误杀的纯逻辑拦住时，才允许立项新门禁。
