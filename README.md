# agentic-sdlc

[![npm version](https://img.shields.io/npm/v/@akjamie/agentic-sdlc?color=6366f1&label=npm)](https://www.npmjs.com/package/@akjamie/agentic-sdlc)
[![version: v2.1.0](https://img.shields.io/badge/version-v2.1.0-6366f1.svg)](package.json)
[![license: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-10b981.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20.19.0-38bdf8.svg)](https://nodejs.org/)
[![tests](https://img.shields.io/badge/tests-362%20tests-10b981.svg)](#development--verification)
[![architecture](https://img.shields.io/badge/governance-L0--L3%20Adaptive%20Dual--Track-f59e0b.svg)](#adaptive-risk-tiered-governance-l0l3)

> **The Intelligent Governance Engine for Autonomous AI Coding.**
> Move fast on routine tasks. Lock down APIs, schemas, and security.
> Never let an autonomous agent wander into production unverified.
>
> Built on [OpenSpec](https://openspec.dev) and [Graphify](https://github.com/safishamsi/graphify).
> The spec is the contract. The gate is the law. Humans stay in control.

---

## ⚡ The Practical Bottlenecks of Autonomous AI Coding

AI coding agents (Claude Code, Cursor, OpenCode, Codex) write hundreds of lines of code in seconds. However, as code generation velocity increases, enterprise engineering teams encounter **three practical bottlenecks in real-world delivery**:

```
                  THE PRACTICAL BOTTLENECKS OF AUTONOMOUS CODING
 ┌───────────────────────────┐  ┌───────────────────────────┐  ┌───────────────────────────┐
 │ 1. Review Bandwidth       │  │ 2. Verification Bias      │  │ 3. Boundary & Assumptions │
 ├───────────────────────────┤  ├───────────────────────────┤  ├───────────────────────────┤
 │ Generation throughput has │  │ When the same agent writes│  │ Natural language leaves   │
 │ outpaced human review     │  │ both code and tests, tests│  │ scope implicit. Agents may│
 │ capacity, risking review  │  │ risk validating own bias  │  │ overstep boundaries and   │
 │ depth dilution.           │  │ rather than actual specs. │  │ cause cascading breaks.   │
 └───────────────────────────┘  └───────────────────────────┘  └───────────────────────────┘
```

1. **Review Bandwidth Asymmetry**: Code generation throughput has scaled by an order of magnitude, but human cognitive capacity for deep architectural comprehension remains constant. When teams are inundated with frequent multi-file PRs, line-by-line review becomes unsustainable, inadvertently diluting review depth on critical paths.
2. **Shared-Context Verification Bias (The "Player == Referee" Dilemma)**: When an agent implements code and writes unit tests within the same reasoning context, tests naturally inherit the agent’s internal interpretations. Passing tests confirm that code aligns with the agent’s own understanding, which can mask divergence from actual system contracts.
3. **Implicit Assumptions & Boundary Spillover**: Natural language prompts are inherently concise, stating localized intent while leaving architectural boundaries, blast-radius limits, and edge behaviors unspecified. Autonomous agents resolve these ambiguities independently and frequently modify high fan-in shared modules, common middleware, or public contracts to satisfy a localized prompt. Without early alignment on scope and contracts, unverified boundary crossovers trigger unintended cascading regressions across dependent components.

> **Why prompts alone (`AGENTS.md`, `CLAUDE.md`) cannot fix this:**  
> Prompts are **guidelines**, not deterministic gates. Under complex task and token constraints, agents prioritize code completion over subtle governance boundaries. Robust governance requires **deterministic exit-coded gates, Git-anchored contracts, and independent verification**.

### The Solution: Adaptive Dual-Track SDLC (`asdlc`)

`agentic-sdlc` bridges these bottlenecks with a **practical, Git-native governance plane**:
- 🚀 **Frictionless Agility for Routine Work (L0 / L1)**: Pure test additions, documentation updates, and bounded local refactors run in a streamlined **Single-PR** mode with automated validation and zero red tape.
- 🛡️ **Structured Rigor for High-Impact Changes (L2 / L3)**: Cross-boundary APIs (Spring Boot, FastAPI, Go, NestJS), database schemas, security tokens, and constitutional rules enforce **Dual-PR Spec-First** contracts with human sign-off on intent.
- 🔍 **Player ≠ Referee Verification**: Independent Review Agent Sessions (`asdlc-spec-review`, `asdlc-impl-review`) evaluate specifications and implementations against locked contracts in isolated reasoning sessions, eliminating shared-context verification bias.
- 🤝 **Humane In-Place Scope Escalation**: If scope expands or crosses boundaries during implementation, the system **never punishes the engineer** by tearing branches apart. It preserves the single PR in-place, revokes auto-merge, and routes to a Tech Lead for approval.

---

## 🧭 Adaptive Risk-Tiered Governance (L0–L3)

Every change evaluated by `asdlc` is continuously assessed along its lifecycle across core risk vectors (Task Intent, Security/Data Boundaries, and AST Topology/Architecture).

```mermaid
flowchart TD
    REQ["Natural Language Intent / Code Diff"] --> ASSESS{"Neuro-Symbolic Risk Engine<br/>(AI Classifier + Invariant Guard)"}

    ASSESS -->|L0: Trivial / Test / Doc| T_L0["<b>Level L0 · Trivial</b><br/>Tests, Docs, Typo Fixes"]
    ASSESS -->|L1: Bounded Local / Tooling| T_L1["<b>Level L1 · Routine</b><br/>Internal Helpers, CI, Local Logic"]
    ASSESS -->|L2: Cross-Boundary API / Schema| T_L2["<b>Level L2 · Structural</b><br/>FastAPI, SpringBoot, DDL, gRPC"]
    ASSESS -->|L3: Critical Security / Architecture| T_L3["<b>Level L3 · Critical</b><br/>DROP TABLE, Auth Engines, AGENTS.md"]

    subgraph FAST_TRACK ["⚡ Fast-Track: Single PR Flow"]
        T_L0 --> SP1["Direct Implementation<br/>(Spec Delta & Code Co-Located)"]
        T_L1 --> SP1
        SP1 --> V_AUTO["Local asdlc verify<br/>16 Core Gates / 22 Checks"]
        V_AUTO --> PR_AUTO["Single PR to main<br/>(Supervised Human Sign-Off / Auto-Merge in auto mode)"]
    end

    subgraph SPEC_FIRST ["🛡️ Spec-First Track: Dual-PR Flow"]
        T_L2 --> DP1["Spec PR to main<br/>(asdlc pr spec)"]
        T_L3 --> DP1
        DP1 --> G_SPEC["CI Spec Review & Human TL Approval"]
        G_SPEC --> S_LOCK["approvedSha Git SHA Lock<br/>(asdlc approve)"]
        S_LOCK --> DP2["Implementation Unlocked<br/>(asdlc apply)"]
        DP2 --> DP3["Task-Level TDD Red-Green Loop<br/>(asdlc test)"]
        DP3 --> PR_IMPL["Implementation PR to main<br/>(Human Tech Lead Final Gate)"]
    end

    FAST_TRACK -.->|"In-Place Escalation<br/>(Touches API/DDL in Impl)"| ESCALATE["Maintain Single PR in-place<br/>Revoke Auto-Merge & Enforce Human Lead Sign-Off"]
    ESCALATE -.-> PR_IMPL

    classDef l0Style fill:#064e3b,stroke:#10b981,stroke-width:2px,color:#ffffff,rx:6px,ry:6px;
    classDef l1Style fill:#0f766e,stroke:#14b8a6,stroke-width:2px,color:#ffffff,rx:6px,ry:6px;
    classDef l2Style fill:#1e1b4b,stroke:#818cf8,stroke-width:2px,color:#ffffff,rx:6px,ry:6px;
    classDef l3Style fill:#450a0a,stroke:#ef4444,stroke-width:2px,color:#ffffff,rx:6px,ry:6px;
    classDef subFast fill:#022c22,stroke:#059669,stroke-width:1.5px,color:#a7f3d0;
    classDef subSpec fill:#0f172a,stroke:#3b82f6,stroke-width:1.5px,color:#bfdbfe;
    classDef escStyle fill:#451a03,stroke:#f59e0b,stroke-width:2px,color:#fef3c7,rx:6px,ry:6px;

    class T_L0 l0Style;
    class T_L1 l1Style;
    class T_L2 l2Style;
    class T_L3 l3Style;
    class FAST_TRACK subFast;
    class SPEC_FIRST subSpec;
    class ESCALATE escStyle;
```

### Three-Tier Workflow Modes (`supervised` | `spec-first` | `auto`)

`agentic-sdlc` decouples **PR Topology** (`single-pr` vs `spec-first` Dual-PR) from **Merge Authority** (`auto_approval: enabled` vs mandatory human approval):

| Dimension | 1. `spec-first` *(Max Compliance)* | 2. `supervised` *(Default · Enterprise Transition)* | 3. `auto` *(Full Autonomous)* |
| :--- | :--- | :--- | :--- |
| **Target Persona** | Regulated infra, core banking, high-security repos | **Default for enterprise teams** (Single-PR speed for L0/L1, mandatory human merge) | High-maturity autonomous teams |
| **L0 / L1 PR Topology** | **Dual-PR** (`spec-first`) | **Single-PR** (`single-pr`) | **Single-PR** (`single-pr`) |
| **L2 / L3 PR Topology** | **Dual-PR** (`spec-first`) | **Dual-PR** (`spec-first`) | **Dual-PR** (`spec-first`) |
| **L0 / L1 Spec Approval** | `human` (via Spec PR merge) | `not-applicable` (L0) / `automatic` (L1) | `not-applicable` (L0) / `automatic` (L1) |
| **L0 / L1 Impl Review & Merge** | `ai+human` (`auto_approval: disabled`) | **`ai+human` (`auto_approval: disabled`)** | **`ai` (`auto_approval: enabled`, Auto-Merge)** |
| **L2 / L3 Impl Review & Merge** | `ai+human` (`auto_approval: disabled`) | `ai+human` (`auto_approval: disabled`) | `ai+human` (`auto_approval: disabled`) |
| **Monotonic Security Rank** | **Rank 3 (Strictest)** | **Rank 2 (Default Balanced)** | **Rank 1 (Most Permissive)** |

### Governance Tier Matrix (Default: `supervised`)

| Tier | Typical Scope | PR Topology | Spec-First Gate? | Implementation Review | Auto-Merge |
| :---: | :--- | :---: | :---: | :---: | :---: |
| **L0** | Test additions, fixtures, docs, typos, comments | **Single PR** | ❌ None | AI Review + Human Confirmation | 🛡️ **Denied** (Lead Confirmation Required; Auto-Merge in `auto` mode) |
| **L1** | Internal utils, CI workflows, git hooks, local refactors | **Single PR** | ❌ None | AI Review + Human Confirmation | 🛡️ **Denied** (Lead Confirmation Required; Auto-Merge in `auto` mode) |
| **L2** | Public APIs (FastAPI/Spring/Go), schemas, shared libs | **Dual PR** | 🛑 **Enforced** | AI + Human Lead | 🚫 **Denied** (Lead Approval Required) |
| **L3** | Destructive DDL (`DROP`), auth engines, `AGENTS.md` | **Dual PR** | 🛑 **Enforced** | AI + Human Lead | 🚫 **Denied** (Lead Approval Required) |

---

## 🛡️ Non-Negotiable Engineering Invariants

Enterprise teams rely on deterministic code, not agent compliance or prompt enthusiasm. Every invariant is backed by Git-anchored proofs, hash-chain integrity, or exit-coded engines:

| # | Enterprise Invariant | How `asdlc` Enforces It | Failure Mode |
| :-: | :--- | :--- | :--- |
| **1** | **No Apply Before Spec Approval (L2/L3)** | `asdlc apply` physically inspects path-limited Git history for `approvedSha` on `main`. | 🚫 **Hard Refusal** — Zero production code allowed without an approved spec. |
| **2** | **Git-Anchored Anti-Tamper (`spec-tamper`)** | Implementation diffs must NOT modify locked spec files once approved on `main`. | 🚫 **Instant Rejection** — Agents cannot alter requirements to make failing tests pass. |
| **3** | **Anti-Gaming Hash Chain** | Every level transition is sealed in an append-only, SHA-256 hash-chained `risk-history.jsonl`. | 🚫 **Integrity Breach** — Manual downgrades (`L2 -> L1`) are detected and blocked. |
| **4** | **AI Classifier Invariant Defense** | AI semantic classifier output is validated against hard mathematical expectations. | 🚫 **Evasion Shield** — Prompts claiming a `DROP TABLE` is "just a test" are vetoed to L3. |
| **5** | **Zero Untested Code & Anti-Weakening (`test-presence` / `anti-test-weakening`)** | Any change touching production source code (`src/**`, `app/**`) requires test diffs; deleting tests or adding `.skip` / `@Disabled` / `@pytest.mark.skip` is blocked. | 🚫 **Rejection** — Stops AI "code dumps" and test-disabling reward hacks. |
| **6** | **Deterministic AC Assertions (`asdlc test`)** | Parses `- [ ] ACn: (test: <path>)` annotations and runs native test suites. | 🚫 **Fake Claim Gate** — Unimplemented acceptance criteria immediately fail CI. |
| **7** | **Player ≠ Referee Isolation & SHA-Bound Verdicts** | Independent review agent sessions (`asdlc-spec-review`, `asdlc-impl-review`) evaluate contracts and diffs in fresh sessions, binding `reviewedSha` to `HEAD`. | 🚫 **Audit Integrity** — Authoring agents can never grade their own exam or reuse stale approvals. |
| **8** | **Humane In-Place Scope Escalation** | If an L1 change touches an API during implementation, single PR is preserved with mandatory human sign-off. |  **Safe Convergence** — No messy branch rebases; human stays in control. |

---

## 📦 Architecture: The Three Planes

`agentic-sdlc` strictly decouples interface, governance rules, and core execution:

```
┌────────────────────────────────────────────────────────────────────────┐
│ PLANE 3 · Conversational Agent Surface (.agents/skills/)               │
│ Bundled out-of-the-box skills for Claude Code, Cursor, OpenCode, etc.  │
│ Coordinates multi-turn flows, interviews, TDD loops, and reviews.      │
└──────────────────────────────────┬─────────────────────────────────────┘
                                   │ Invokes commands with --json
┌──────────────────────────────────▼─────────────────────────────────────┐
│ PLANE 2 · Governance CLI & Hard CI Gates (bin/asdlc.js)                │
│ Deterministic CLI exit codes (0 = pass, 1 = fail). No LLM fuzziness.   │
│ init · new · lint · approve · apply · test · verify · pr · archive     │
└──────────────────────────────────┬─────────────────────────────────────┘
                                   │ Pure function calls
┌──────────────────────────────────▼─────────────────────────────────────┐
│ PLANE 1 · Core Library & Engines (src/lib/, src/assess/)               │
│ Pure functions, 100% tested, zero side-effects.                       │
│ ├─ assess/    Neuro-symbolic risk evaluation & hash-chain history     │
│ ├─ speclint/  R0–R8 BDD/AC linting & scenario coverage traceability   │
│ ├─ graphify/  Knowledge graph & code AST topology discovery           │
│ └─ verify/    13 core gates / 19 atomic checks                         │
└────────────────────────────────────────────────────────────────────────┘
```

---

## 🏛️ Explicit Architectural Boundaries & Non-Goals

To maintain high engineering discipline and avoid platform over-engineering, `agentic-sdlc` establishes three explicit architectural boundaries:

1. **Strict Spec Immutability on L2/L3 (`spec-tamper` — Why We Explicitly Reject `asdlc amend`)**:
   - In autonomous AI coding, allowing an in-flight spec amendment (`asdlc amend`) inside an active implementation loop opens the door to **Agent Reward Hacking**: an agent failing a difficult contract test could quietly modify the specification to match its buggy code rather than fixing the implementation.
   - For routine changes (L0/L1), engineers and agents already iterate freely within Single-PR mode.
   - For high-impact contracts (L2/L3), once a spec is approved and its Git commit hash locked (`specSha`), **the specification is immutable law**. If implementation reveals a genuine architectural flaw or contract gap, the change must be closed and re-scaffolded via `asdlc new`. A bad spec is never mutated in-place.

2. **Single-Repository Sovereign AST & Git Boundary (Why We Do Not Orchestrate Multi-Repo State Machines)**:
   - `1 Repository = 1 AST Knowledge Graph + 1 Git History + 1 Autonomous Verification Boundary`.
   - Cross-repository orchestration across microservices introduces distributed state-machine split-brain risks, partial rollouts, and brittle inter-repo lockups. Cross-service contract alignment belongs in upstream System Design RFCs / Architecture Epics (`proposal.md ## System Design refs`), while each repository sovereignly governs and independently verifies its own contracts, tests, and blast radius.

3. **Session-Isolated Agent Review & Platform-Native RBAC (Player ≠ Referee)**:
   - Review is not a cosmetic echo stub in CI. `asdlc` provides dedicated, independent review skills (`asdlc-spec-review`, `asdlc-impl-review`) designed to run in fresh, isolated agent sessions outside the authoring agent's context.
   - We do not reinvent bespoke user RBAC or token auth engines inside the CLI. Enterprise access control and merge permissions are delegated to platform-native, battle-tested Git forge controls (GitHub/GitLab `CODEOWNERS`, protected branch rules, and signed commits).

---

## 🚀 Quickstart: 5-Minute Walkthrough

> 🧭 **New to Agentic SDLC?**  
> Follow our hands-on [**30-Minute Getting Started Guide (docs/getting-started.md)**](docs/getting-started.md) for a step-by-step walkthrough with copy-paste examples, AI grilling guidance, and expected CLI outputs from zero install to your first verified Spec PR!

### 1. Installation

```bash
# Install globally via npm
npm install -g @akjamie/agentic-sdlc

# Initialize your repository with OpenSpec, Graphify, and bundled skills
asdlc init

# Verify environment & toolchain health
asdlc doctor
```

### 2. Scenario A: Agile Routine Change (Level L1 · Single-PR)

```bash
# 1. Start a routine change (automatically inferred as L1)
asdlc new "add memory cache helper with TTL eviction"

# 2. Directly implement using the task-level TDD loop (no Spec PR or `asdlc approve` needed!)
asdlc apply memory-cache-helper

# 3. Verify locally against 16 core gates (22 atomic checks)
asdlc verify memory-cache-helper

# 4. Open Single PR (co-locates spec delta and code)
asdlc pr memory-cache-helper main
# → Supervised Single-PR: AI reviews automatically, human confirms merge
#   (or auto-merges unattended when workflow_mode is set to 'auto')
```

### 3. Scenario B: High-Impact API Change (Level L2 · Dual-PR Spec-First)

```bash
# 1. Start an API change (automatically detected as L2 Spec-First)
asdlc new "create FastAPI user authentication router"

# 2. Agent runs conversational grill-me to settle design in clarifications.md
#    Drafts proposal.md, design.md, and specs/

# 3. Open Spec PR (triggers CI AI Spec Review)
asdlc pr user-auth main

# 4. Human Tech Lead reviews & merges Spec PR to main.
#    asdlc approve locks the specSha!

# 5. Implementation is now unlocked
asdlc apply user-auth

# 6. Execute TDD loop and verify code + test presence
asdlc test user-auth
asdlc verify user-auth

# 7. Open Implementation PR (attaches asdlc:impl-review)
asdlc pr user-auth main
# → Mandatory Human Tech Lead approval required before trunk merge!
```

### 4. Global Configuration (`asdlc config`) & Mode Overrides

Manage global defaults in `~/.asdlc/config.yaml` or override them per execution:

```bash
# Set global default workflow mode (supervised | spec-first | auto)
asdlc config set workflow_mode supervised

# Query global settings (secrets masked automatically)
asdlc config get workflow_mode
asdlc config list
asdlc config list --json

# Override mode per change or command
asdlc new "my change" --mode spec-first
asdlc apply my-change --mode auto
```

Precedence hierarchy:
```text
CLI (--mode) > Env (ASDLC_WORKFLOW_MODE) > Repo (.asdlc/policy.yaml) > Global (~/.asdlc/config.yaml) > Default ('supervised')
```
*Note: Monotonic security rank (`spec-first (3) > supervised (2) > auto (1)`) fails closed if a lower-tier configuration attempts to relax a stricter repository policy.*

---

## 🧰 Bundled Out-of-the-Box Skills

`asdlc` includes production-grade agent skills installed automatically into `.agents/skills/`. Your AI assistant (Claude Code, Cursor, OpenCode, Antigravity IDE) immediately gains enterprise SDLC capabilities:

| Skill | Role in Agentic SDLC |
| :--- | :--- |
| [`asdlc-init`](assets/skills/asdlc-init/SKILL.md) | One-command bootstrapping of OpenSpec, Graphify AST, policies, and automatic tech stack / test runner discovery. |
| [`asdlc-new`](assets/skills/asdlc-new/SKILL.md) | Stage 1 & 2: Multi-source intake (`--from-file`, `--from-issue`), AST explore, and conversational `grill-me`. |
| [`asdlc-lint`](assets/skills/asdlc-lint/SKILL.md) | Enforces deterministic BDD GIVEN/WHEN/THEN, R5 scenario-to-AC coverage, and `[OPEN]` clarification gates. |
| [`asdlc-pr`](assets/skills/asdlc-pr/SKILL.md) | Smart PR dispatcher: automatically handles Spec PR vs. Implementation PR. |
| [`asdlc-approve`](assets/skills/asdlc-approve/SKILL.md) | Stamps Git `specSha` lock and truthful merge provenance upon Spec PR merge (Track A Dual-PR; waived for Track B Single-PR). |
| [`asdlc-apply`](assets/skills/asdlc-apply/SKILL.md) | Strict task-level TDD engine (`Red -> Green -> Refactor -> Evidence -> Converge`) with PR review triage (`--from-pr`). |
| [`asdlc-verify`](assets/skills/asdlc-verify/SKILL.md) | Pre-flight audit across 16 core gates / 22 atomic checks (test presence, anti-test-weakening, test fidelity, symbol grounding, scope-creep guard, evidence, tamper guard, schema). |
| [`asdlc-spec-review`](assets/skills/asdlc-spec-review/SKILL.md) | Independent review agent: 6-dimensional spec review before human lead approval. |
| [`asdlc-impl-review`](assets/skills/asdlc-impl-review/SKILL.md) | Independent review agent: Player ≠ Referee verification with test execution and Anthropic convergence rules. |
| [`asdlc-archive`](assets/skills/asdlc-archive/SKILL.md) | Syncs specs to living catalog, refreshes AST graph, and updates system status. |
| [`asdlc-doctor`](assets/skills/asdlc-doctor/SKILL.md) | 12-invariant diagnostic engine with 1-click automated remediation (`--fix`). |
| [`asdlc-status`](assets/skills/asdlc-status/SKILL.md) | Real-time change lifecycle dashboard and next actionable command guidance. |

> *Note: Specialized sub-skills (such as [`asdlc-intake`](assets/skills/asdlc-intake/SKILL.md) for enterprise issue tracker SSO/MCP customization) are internal helpers invoked by primary stage skills like `asdlc-new` and do not require standalone user execution.*

---

## 🔍 What `asdlc verify` Checks (3-Layer, 16 Core Gates / 22 Atomic Checks)

Every implementation diff must pass the 16 core deterministic gates (22 atomic checks across 3 layers) in `asdlc verify`:

```mermaid
flowchart TD
    V["<b>asdlc verify &lt;ID&gt;</b><br/>Deterministic Implementation Gatekeeper"]

    subgraph TIER1 ["Tier 1 · Contract & Hash-Chain Integrity"]
        G_APPROVED["<b>approved-spec</b><br/>Matches commit on main"]
        G_TAMPER["<b>spec-tamper</b><br/>Zero spec modifications in Impl PR"]
        G_LEVEL["<b>level-integrity</b><br/>Hash-chain tamper check"]
        G_ARTIFACTS["<b>artifacts</b><br/>proposal, tasks, spec delta present"]
        G_SYMBOLS["<b>spec-symbol-grounding</b><br/>Cited prod paths exist &amp; code touched"]
    end

    subgraph TIER2 ["Tier 2 · Code & Test Fidelity (TDD Invariants)"]
        G_PRESENCE["<b>test-presence</b><br/>Code changes mandate test changes"]
        G_WEAKEN["<b>anti-test-weakening</b><br/>Blocks deleted or newly skipped tests"]
        G_FIDELITY["<b>test-fidelity</b><br/>Blocks vacuous mock-only test files"]
        G_TDD["<b>tdd-evidence</b><br/>Recorded test execution logs"]
        G_BDD["<b>BDD + AC Traceability</b><br/>GIVEN/WHEN/THEN + (test: path)"]
        G_TASKS["<b>tasks-complete</b><br/>All tasks checked off in tasks.md"]
    end

    subgraph TIER3 ["Tier 3 · Scope & Governance Invariants"]
        G_ESCAPE["<b>risk-escape</b><br/>Detects unannounced API/DDL escalations"]
        G_SCOPE["<b>scope-creep-guard</b><br/>Blocks undeclared config/governance edits"]
        G_HUMAN["<b>human-gate</b><br/>Enforces Tech Lead sign-off for L2/L3"]
        G_PR["<b>pr-type</b><br/>Path classification & single-PR validation"]
        G_SCHEMA["<b>schema-managed</b><br/>Central install + pinned version"]
    end

    V --> TIER1
    V --> TIER2
    V --> TIER3

    classDef rootStyle fill:#1e1b4b,stroke:#818cf8,stroke-width:2px,color:#ffffff,rx:8px,ry:8px;
    classDef tierStyle fill:#020617,stroke:#334155,stroke-width:1.5px,color:#94a3b8;
    classDef gateStyle fill:#0f172a,stroke:#0284c7,stroke-width:1px,color:#f1f5f9,rx:5px,ry:5px;

    class V rootStyle;
    class TIER1,TIER2,TIER3 tierStyle;
    class G_APPROVED,G_TAMPER,G_LEVEL,G_ARTIFACTS,G_SYMBOLS,G_PRESENCE,G_WEAKEN,G_FIDELITY,G_TDD,G_BDD,G_TASKS,G_ESCAPE,G_SCOPE,G_HUMAN,G_PR,G_SCHEMA gateStyle;
```

---

## 🛠️ CLI Reference

```bash
asdlc init                         # Scaffold repository with OpenSpec, Graphify, skills, .gitignore & stack discovery
asdlc new "<intent>" [--from-file] # Scaffold change, intake (--from-issue), grill-me & spec authoring
asdlc lint <ID> [--verbose]        # Validate BDD scenarios, AC rules, Impact envelope & DAG
asdlc pr <ID> [target] [--org]     # Smart PR creator (auto-creates GitHub repo if origin is missing)
asdlc approve <ID>                 # Record approvedSha & truthful merge provenance (Track A; no-op in Single-PR)
asdlc go <ID> [--in-place] [--from-pr #<N>]  # Alias for `asdlc apply` (autonomous goal-mode DAG + review + verify + PR)
asdlc apply <ID> [--concurrency <n>] [--runner-mode <goal|guided>] [--in-place] [--from-pr #<N>]
asdlc config set runner.mode <goal|guided>   # Configure global runner execution pace
asdlc test <ID> [--verbose] [--json]         # Compact acceptance test runner mapped to spec ACs
asdlc verify <ID> [--verbose]                # Audit diff against all 16 core gates (22 atomic checks)
asdlc archive [<ID> | --merged]    # Post-merge compaction: sync living specs & refresh code graph
asdlc doctor [--fix]               # 12-point toolchain & governance health check
asdlc status [<ID> | --metrics]    # Change progress, DAG state (--json), portfolio dashboard, or metrics
asdlc upgrade [--global]           # Seamless upgrade of CLI, engine, and schemas
```

---

## ⚙️ V2 Local DAG Runner & Autonomous `goal` Mode (`v2.0.0`)

The `v2.0.0` release introduces the **Local DAG Runner** (`src/run/`) with dual-mode execution (`goal` vs `guided`), evolving `asdlc apply` / `asdlc go` without breaking any V1 IDE workflows:

### Runner Execution Modes (`goal` vs `guided`)

| Capability | `guided` *(Default · Human-in-the-Loop)* | `goal` *(Hands-Off Long-Running)* |
| :--- | :--- | :--- |
| **Risk Eligibility** | All levels (`L0`–`L3`) | `L0` / `L1` (auto-escalates to `guided` / human gate on `L2`/`L3` risk) |
| **Wave & Pre-Review Pauses** | Pauses after each wave and before AI review | Runs end-to-end without pausing (`DAG -> Review -> Verify -> PR`) |
| **Integration Test Failure** | Reverts merge and pauses (`integration_test_failed`) | **Recursive Self-Improve**: reverts, auto-requeues with failure context & self-heals |
| **Pre-PR Verify Failure** | Fails closed immediately | Auto-retries transient failures once, then invokes impl harness to self-heal + re-review |
| **Auto-PR & Repo Bootstrap** | Opt-in via `--auto-pr` | Enabled by default (`--no-auto-pr` to disable); auto-creates private GitHub repo if `origin` is missing |
| **PR Comment Loop (`--from-pr`)** | Prints triage list for IDE Agent / human | Auto-fixes `actionable` + `suggestion` + AI review comments, re-verifies, pushes & resolves threads |
| **Execution Workspace** | Isolated `.asdlc/worktrees/` (default) or `--in-place` (`concurrency=1`) | Isolated `.asdlc/worktrees/` (default) or `--in-place` (`concurrency=1` in repo root) |

### TUI Output Preview (`asdlc go` / `asdlc test` / `asdlc verify`)

```text
  ▄▀█ █▀ █▀▄ █   █▀▀
  █▀█ ▄█ █▄▀ █▄▄ █▄▄  Agentic Engineering Engine

  guandan · L1 · mode: goal · impl: opencode (deepseek-v4.1-flash) · review: agy (gemini-4-hydrogen)
  13 tasks · 13 pending
  ────────────────────────────────────────────────────────────────
▸ [T4] Deck, card identity, and seeded deal (AC9, AC10, AC11)
  ✓ agent finished in 53.4s (2 commit(s)) · verifying tests...
  ✓ TDD red -> green -> merged [1/13 done]

▸ [Review] agy (gemini-4-hydrogen)
✓ All 13 task(s) completed (1.1s) · review: APPROVE (fixRounds=0)
✓ verify passed (20/22 checks, 2 skipped) · human-gate: auto-merge DENIED
✓ Implementation PR automatically created: https://github.com/org/repo/pull/1
```

Compact `asdlc test` & progressive `asdlc verify` / `asdlc lint` output (use `--verbose` for full lists):

```text
• running acceptance tests for guandan (43 ACs across 13 file(s))...
✓ all acceptance tests passed (43 ACs, 13 files, 4.7s)
```

Key architectural pillars:
- **Impact Envelope & `.sdd/` DAG**: `proposal.md` declares a structured `## Impact` YAML `paths:` block (validated at `asdlc lint`), and `.sdd/changes/<ID>/tasks.yaml` defines tasks with `id`, `dependsOn`, `ac`, and `scope`.
- **Isolated Worktrees / `--in-place`, Trusted Tests & `merge --no-ff`**: Ready tasks run in isolated Git worktrees (or serially in the repo root with `--in-place`), enforce Red → Green TDD verification, and merge via `git merge --no-ff`.
- **Cross-Process Locks & Hash-Chained Ledger**: `.sdd/changes/<ID>/runner-events.jsonl` records SHA-256 hash-chained events and bound review credentials (`specSha`, `planHash`, `headSha`, `diffDigest`).
- **Smart Staging & `.gitignore` Protection**: `asdlc init` seeds mainstream language ignore rules (`node_modules/`, `dist/`, `__pycache__/`, `target/`, etc.) and `asdlc pr` groups skipped artifact warnings cleanly without flooding the terminal.

See [**V2 Local DAG Runner Guide**](docs/v2-dag-runner.md) for the step-by-step walkthrough.

---

## 🧪 Development & Verification

`agentic-sdlc` is built to enterprise testing standards. Every feature is backed by rigorous unit, integration, and simulation tests:

```bash
git clone https://github.com/akjamie/agentic-sdlc.git
cd agentic-sdlc
npm install

# Run complete test suite (355 tests: 354 passing, 1 POSIX-only skipped on Windows)
npm test

# Run end-to-end multi-language simulation tests
node --test test/simulation.test.js
```

---

---

## 🔒 1.x Schema & CLI Compatibility Contract (SemVer)

Within the `1.x` major release line, `@akjamie/agentic-sdlc` guarantees backward compatibility (additive-only evolution; no breaking field removals or renames) for:
- **CLI `--json` Payloads**: `asdlc lint --json`, `asdlc verify --json`, `asdlc test --json`, `asdlc status --json`, `asdlc status --metrics --json`, and `asdlc apply --from-pr --json`.
- **Change Metadata (`.openspec.yaml`)**: `schema`, `level`, `workflowMode`, `governanceMode`, `status`, `specSha`, `approvedAt`, `reviewRounds`, and `escalated`.
- **Tamper-Evident Risk Ledger (`.asdlc/risk-history.jsonl`)**: Append-only SHA-256 hash-chained records (`v`, `ts`, `level`, `prevHash`, `hash`, `signals`).
- **AI Review Payload Contract (`asdlc.review/1`)**: Formal `<!-- asdlc:review-round:<n> -->` comment anchors, `(ref: #<threadId>)` commit trailers, and `asdlc:needs-human-arbitration` escalation markers.

---

## 📚 Documentation Center
 
Explore the complete documentation in the [`docs/`](docs/) directory:
 
- ⚙️ [**V2 Local DAG Runner Guide**](docs/v2-dag-runner.md): Step-by-step guide to `tasks.yaml`, Impact envelopes, `runner.mode`, concurrent worktrees, and ledger resume.
- 🤝 [**Enterprise Operating Model & Collaboration Playbook**](docs/operating-model.md): How Developers, Pre-Lead AI Review Bots, Tech Leads, and managed Jenkins nodes collaborate with 3-round autonomous convergence.
- ⏱️ [**30-Minute Getting Started Guide**](docs/getting-started.md): Frictionless step-by-step tutorial from install to first Spec PR.
- 📐 [**Spec Format & Lint Reference**](docs/spec-format.md): Human-readable guide to R0–R8 lint rules with pass/fail examples.
- 🌐 [**Quickstart Guide (Bilingual)**](docs/quickstart.md): End-to-end walkthrough covering the complete 7-stage lifecycle.
- 🏛️ [**System Architecture & Whitepaper**](docs/about.md): Why Agentic SDLC, L0–L3 governance, and Git SHA anti-tamper locks.
- 🩺 [**Environment Doctor Manual**](docs/doctor.md): Diagnostic reference for all 12 health checks and `--fix` automated healing.
- ⌨️ [**CLI Command Reference**](docs/usage.md): Full flag, option, and exit code reference for all `asdlc` commands.
- 📖 [**Standard Glossary**](docs/glossary.md): Authoritative lexicon for living specs, spec SHAs, and architectural god nodes.
 
---
 
## 🤝 Community & Contributing
 
We welcome contributions from developers, architects, and researchers advancing the state of Agentic Software Engineering!
 
- **Contributing Guide**: Check out [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, development conventions, and PR expectations.
- **Specification & Linting Reference**: Read [docs/spec-format.md](docs/spec-format.md) for R0–R8 pass/fail examples, BDD rules, and troubleshooting remedies.
- **IDE Slash-Command Parity**: First-class slash commands (`/asdlc-*`) across Claude Code, OpenCode, Pi, Antigravity, GitHub Copilot, Cursor, Trae, and Windsurf (see [docs/usage.md](docs/usage.md)).
- **Architectural Specs**: Read [docs/architecture.md](docs/architecture.md) for deep dives on the 3-plane model.
- **Documentation Index**: See [docs/README.md](docs/README.md) for the active documentation catalog.

---

## 📄 License & Attribution

Distributed under the **Apache-2.0 License**. See [LICENSE](LICENSE) and [NOTICE](NOTICE) for details.

```markdown
Project: agentic-sdlc (Enterprise Agentic SDLC Governance)
Author: Jamie Zhang (@akjamie)
Repository: https://github.com/akjamie/agentic-sdlc
```
