# Usage Guide

## Prerequisites

- Node.js >= 20.19.0
- Git
- (uv or pip for Graphify — `asdlc init` installs it for you)

## Install asdlc

Install it from npm, your internal tarball, or git:

```bash
# A. from public npm registry
npm install -g @akjamie/agentic-sdlc

# B. directly from remote git repository (npm v12+ requires --allow-git=all)
npm install -g --allow-git=all git+https://github.com/akjamie/agentic-sdlc.git

# C. local development
npm install -g .
```

> [!NOTE]
> **npm v12+ Security Policy (`EALLOWGIT`)**:
> Starting with **npm v12** (Node.js 24+), fetching packages from Git references is disabled by default (`allow-git = "none"`). When installing directly from GitHub, pass `--allow-git=all` (or configure `allow-git=all` in `~/.npmrc`). If overwriting a previously installed binary, append `--force`.

The engines (OpenSpec, Graphify) are installed by `asdlc init`, not by hand.

## Set up a repository (once)

```bash
cd your-repo
asdlc init
```

This one command:

1. provides bundled OpenSpec (zero-intrusion into non-Node repos; no rogue package.json/node_modules) and Graphify (uv/pip)
2. runs OpenSpec initialization and wires your agentic IDE (auto-detected)
3. provides the managed schema centrally or statelessly — no per-repo copy
4. installs bundled skills (`grilling`, `asdlc-intake`, `asdlc-apply`, `asdlc-spec-review`, `asdlc-impl-review`) and slash commands across all detected IDE tools
5. writes `openspec/config.yaml` (governance rules + lint policy + auto-discovered `test.runner` for Java/Python/Go/Rust/Node)
6. writes `.sdlc/policy.yaml` (platform-owned; protect with CODEOWNERS)
7. writes `AGENTS.md` routing (workflow + system status from the code graph + discovered stack commands)

---

## 🤖 IDE Slash-Command & Tool Parity Matrix

`asdlc init` and `asdlc update` auto-detect configured AI tools in your repository and guarantee consistent slash commands and skills across all environments:

| Tool | Detected Marker | Slash Commands Path | Command Format | Skills Target |
| :--- | :---: | :--- | :---: | :--- |
| **Claude Code** | `.claude/` | `.claude/commands/asdlc-*.md` | Markdown (`.md`) | `.claude/skills/` |
| **OpenCode** | `.opencode/` | `.opencode/commands/asdlc-*.md` | Markdown (`.md`) | `.opencode/skills/` |
| **Pi (`oh-my-pi`)** | `.pi/` | `.pi/prompts/asdlc-*.md` | Markdown (`.md`) | `.pi/skills/` |
| **Antigravity** | `.agents/` (or `.antigravity/`) | `.agents/workflows/asdlc-*.md` | Markdown (`.md`) | `.agents/skills/` |
| **GitHub Copilot** | `.github/` | `.github/prompts/asdlc-*.prompt.md` | Copilot (`.prompt.md`) | `.github/skills/` |
| **Cursor** | `.cursor/` | `.cursor/commands/asdlc-*.md` | Markdown (`.md`) | `.cursor/skills/` |
| **Trae** | `.trae/` | `.trae/commands/asdlc-*.md` | Markdown (`.md`) | `.trae/skills/` |
| **Windsurf / Devin** | `.windsurf/` (or `.devin/`) | `.windsurf/workflows/asdlc-*.md` | Markdown (`.md`) | `.windsurf/skills/` |
| **Gemini CLI** | `.gemini/` | `.gemini/commands/asdlc/*.toml` | TOML (`.toml`) | `.gemini/skills/` |

### Standard Slash Commands
- `/asdlc-new` — Stage 1/2: Grounding, high-signal grilling interview, settle clarifications, author specs.
- `/asdlc-lint` — Stage 3: Deterministic BDD & AC quality checks (R0–R8).
- `/asdlc-pr` — Stage 3.5: Automated Spec/Impl PR generation with governance labels.
- `/asdlc-fix` — Fix PR review comments on any Spec or Implementation PR (auto-detected).
- `/asdlc-approve` — Stage 4: Git-anchored `specSha` lock & transition to `READY_FOR_IMPL`.
- `/asdlc-apply` — Stage 5: Guarded task-level TDD implementation loop.
- `/asdlc-test` — Stage 5.5: Execute AC test runners mapped to requirements.
- `/asdlc-verify` — Stage 6: Audit 16 core gates / 22 atomic checks.
- `/asdlc-archive` — Stage 7: Merge deltas to living specs & refresh AST graph.
- `/asdlc-status` — Change orientation or compact repository portfolio view.
- `/asdlc-doctor` — Toolchain diagnostic check validating per-tool command & skill health.

---

## The seven stages

### 1. Start a spec — `asdlc new "<requirement>"`
<!-- Note: Stage 1 is numbered 2 in the 7-stage pipeline (init is 1). -->

```bash
asdlc new "i want to build jwt authentication for payment api"
# or snapshot local PRD/design docs and external Jira/GitHub/Confluence tickets:
asdlc new "add rate limiting" --from-file ./docs/prd.md --from-issue TECH-1234
# or with explicit ID override:
asdlc new "add rate limiting" --id tech-1234
```

Derives a clean canonical slug (e.g. `jwt-authentication-payment-api` or `tech-1234-rate-limiting`),
scaffolds `openspec/changes/<slug>/`, refreshes the knowledge graph, writes `explore.md`
(grounded in queries using the requirement terms), and seeds `clarifications.md`.

Then:

1. **Batch-Grill the author.** Your IDE agent runs the `grilling` skill using the
   **`batch-grill-me`** protocol (evaluating the entire decision frontier in 1-2 structured
   batches with recommended defaults) and records settled decisions in `clarifications.md`.
2. **Author the spec.** Write `proposal.md`, `specs/<capability>/spec.md`, and
   `review.md`, grounded in `explore.md`.

### 2. Check the spec — `asdlc lint <ID>`

```bash
asdlc lint TECH-1234
```

Checks: required artifacts, review verdict `APPROVE`, no blocking findings, BDD
shape, scenario-to-AC coverage (`R5-scenario-coverage`), and AC→test mapping. Run before opening the spec PR.

### 3. Approve — merge the spec PR, then `asdlc approve <ID>`

> **Single-PR mode (L0 / L1 under `supervised` or `auto`)**: A separate Spec PR and `asdlc approve` are **waived** — spec and code are submitted together in a single PR, and human approval happens at the final PR merge. Proceed directly to `asdlc apply <ID>` (running `asdlc approve <ID>` manually is an idempotent no-op that marks `status: ready_for_impl` without bypassing human review).

For **Track A (L2 / L3 or `--mode spec-first`)**:

```bash
asdlc pr TECH-1234 main
```

The pre-push hook triggers Jenkins (`asdlc lint`), which posts a commit status.
A human merges the spec PR — **the merge is the approval**. Run `git fetch` first so your local repo sees the merged spec on the target branch (e.g. `origin/main`), then run:

```bash
git fetch origin
asdlc approve TECH-1234
```

### 4. Implement — `asdlc apply <ID>`

```bash
asdlc apply TECH-1234
# or fix review comments on any open Spec or Implementation PR:
asdlc fix 42
```

The applicable governance path checks spec approval before implementation. In an IDE workflow, the installed `/asdlc-apply` skill guides task-level TDD and convergence. When a local DAG plan is available, `asdlc apply` can run it with the configured `guided` or `goal` runner mode; see the [DAG runner guide](v2-dag-runner.md).

### 4.5 Fix PR review comments — `asdlc fix <PR>`

One command for both Spec PRs and Implementation PRs; the PR type and change ID are auto-detected from PR labels/title/branch and `.openspec.yaml`:

```bash
asdlc fix 57                  # auto-detect Spec vs Impl PR and change ID
asdlc fix 57 --dry-run        # triage only, no writes
asdlc fix 57 --no-fix         # show findings without invoking the harness
asdlc fix 57 --json           # machine-readable triage JSON
asdlc fix 57 --change <ID>    # explicit change override
asdlc fix 57 --type spec      # explicit PR type override
asdlc fix 57 --resolve-thread <threadId>   # Implementation PR thread resolution
```

- **Spec PR**: amends `openspec/changes/<ID>/`, runs `asdlc lint <ID>`, commits, and pushes (standalone terminal auto-fixes; agent/JSON contexts print findings).
- **Implementation PR**: runs 4-way triage; in `goal` mode a standalone terminal fixes, verifies, pushes, and resolves threads; agent/JSON contexts stay triage-only.
- **Merged/closed PRs are refused**: a merged Spec PR points to `asdlc approve <ID>`, a merged Implementation PR points to `asdlc archive <ID>`.
- Legacy forms remain supported: `asdlc new <ID> --from-pr <PR>` (spec) and `asdlc apply <ID> --from-pr <PR>` (impl).

### 5. Acceptance Tests — `asdlc test <ID>`

```bash
# Local TDD validation: run tests mapped from change specs
asdlc test TECH-1234

# Independent review / CI gate execution: output structured JSON for AI review
asdlc test TECH-1234 --json
```

Executes all test files mapped via `(test: <path>)` in `specs/**/*.md`.
- **Local TDD**: Agents run it locally to verify red-to-green transitions.
- **Independent Review / CI Gate**: `asdlc-impl-review` (run by an independent review agent or PR automation) executes it independently to enforce **Player ≠ Referee** (blocking merge if any test fails).

### 6. Verify — `asdlc verify <ID>`

```bash
asdlc verify TECH-1234 --repo your-repo
```

Runs on the implementation PR in CI. Exit code non-zero = do not merge.

### 7. Post-Merge Compaction — `asdlc archive <ID>` or `asdlc archive --merged`

```bash
# Archive a specific merged change
asdlc archive TECH-1234

# Or compact all merged changes in batch
asdlc archive --merged
```

Executed post-merge: syncs delta specs to `openspec/specs/` without mutating root `README.md` (eliminating merge-conflict hotspots), refreshes the AST code graph, and refreshes `AGENTS.md` only on constitutional governance changes.

## Navigation

```bash
asdlc status TECH-1234   # where am I in the seven stages?
asdlc doctor             # is my environment set up correctly?
```

## Language Control (`en` / `zh-CN`)

PR governance summaries (`renderPRComment`) and agent spec-authoring guidance default to **English (`en`)** so PR descriptions never mix English headers with Chinese banners.

Resolution follows a 5-tier precedence chain:
1. **CLI flag**: `asdlc new "..." --lang zh-CN` or `asdlc pr <ID> --lang zh-CN`
2. **Environment variable**: `ASDLC_LANG=zh-CN`
3. **Repository policy (`.sdlc/policy.yaml`)** *(recommended for team-wide PR consistency; read from `baseRef`)*:
   ```yaml
   language: zh-CN   # or: en (default)
   ```
4. **Global user config**: `asdlc config set language zh-CN` (or `ui.language`)
5. **Default**: `en`

Machine-parsed anchors (`Auto-Merge DENIED`, `L0–L3`, `workflow_mode`, `implementation_review`, `<!-- asdlc:review-round:N -->`) remain invariant across locales.

## Spec gap handling

If implementation reveals a spec problem, classify it:

| Class | What | Action |
|---|---|---|
| A | Implementation error | Reproduce with a test, fix in this PR |
| B | Missing test | Add the test, stay in this PR |
| C | Spec gap / conflict | Close the change; start a fresh `asdlc new` |
| D | Post-merge defect | New Jira bug; if the spec itself is wrong, `asdlc new` |

A bad spec is **never edited** — close it and start fresh.
