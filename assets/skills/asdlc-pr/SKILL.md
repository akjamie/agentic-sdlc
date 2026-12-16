---
name: asdlc-pr
description: "Open a Spec or Implementation PR: pre-flight checks (lint vs verify), smart staging, auto-extract title/body, and attach labels (asdlc:spec-review vs asdlc:impl-review) for independent review agents."
---

# /asdlc:pr - Automated Pull Request Engine (Spec & Implementation)

This skill opens a **Spec PR** (Stage 3) or an **Implementation PR** (Stage 6.5) with deterministic pre-flight quality gates, smart staging guards, and distinct labels routing to independent review agent sessions.

---

## Command

```powershell
asdlc pr <CHANGE_ID> [targetBranch] [--org <org>]
```

- `[targetBranch]`: Target branch to merge into (e.g. `main`, `master`, `develop`). Optional — defaults to `.openspec.yaml`'s `targetBranch` or the repository's default branch (`resolveDefaultBranch`).
- `[--org <org>]`: Optional GitHub organization / GitLab group override when auto-creating a missing `origin` remote (precedence: `--org` > `ASDLC_GIT_ORG` > `~/.asdlc/config.yaml` `git.org` > personal account).
- Zero manual flags: `asdlc pr` automatically detects whether to open a Spec PR (Track A) or an Implementation / Single PR (Track A/B).

---

## Two-Track Lifecycle & Pre-flight Gates

| PR Type | Track & Moment | Pre-Flight Guard | Auto Labels | Review Automation Trigger |
| :--- | :--- | :--- | :--- | :--- |
| **Spec PR** | **Track A** Stage 3 (L2/L3/`spec-first` after drafting proposal & specs) | **`asdlc lint <ID>`**<br>(0 blocking BDD/AC issues) | `asdlc:spec-review`<br>`spec` | Runs `asdlc lint` + routes to **Independent Spec AI Review** (`asdlc-spec-review`) |
| **Impl / Single PR** | **Track A** Stage 6.5 or **Track B** (L0/L1 Single-PR after TDD & tasks complete) | **`asdlc verify <ID>`**<br>(all verification gates pass) | `asdlc:impl-review`<br>`impl` | Runs `asdlc verify` + routes to **Independent Impl AI Review** (`asdlc-impl-review`) |

---

## Execution Pipeline

1. **Auto-Detection (Spec PR vs Implementation PR)**:
   `asdlc pr` inspects the state machine deterministically without requiring manual flags:
   - **Detected as Implementation PR (`impl`) if ANY of these conditions match**:
     - `.openspec.yaml` has `status: ready_for_impl` or a locked `specSha`.
     - Spec intent commit is already merged on `<targetBranch>`.
     - Branch name starts with `impl/`.
     - Single-PR change (`L0`/`L1` under `supervised`/`auto`) with source code changes outside `openspec/changes/<slug>/`.
     - Source code changes exist outside `openspec/changes/<slug>/` and tasks in `tasks.md` are marked complete.
   - **Detected as Spec PR (`spec`) otherwise**:
     - Spec artifacts (`proposal.md`, `specs/**`) are in drafting/review stage before approval.

2. **Pre-flight Quality Gate & Subagent Empirical Pre-Flight (Single Owner)**:
   - **Spec PR**: runs `asdlc lint <ID>`. Fails fast if any blocking BDD or acceptance criteria findings exist.
   - **Impl PR**:
     - **Subagent Pre-Flight** (skip for `L0` docs-only changes, if already run on this exact tree in the current session, or silently if the host has no subagents): spawn **1 fresh-context subagent** fed **only** `proposal.md`, `specs/**/spec.md`, base `REVIEW.md`, `git diff <targetBranch>`, and untracked new files from `git status --porcelain -uall` (no author chat history). Any empirical boundary probes MUST run in a scratch/temp directory (`os.tmpdir()`) with **zero writes to the repository worktree**. Fix any blocking defect locally before pushing (strictly advisory; never feeds or exempts remote PR review).
     - Runs `asdlc verify <ID>` (including `test-fidelity`, `spec-symbol-grounding`, and `scope-creep-guard`). Fails fast if any verification checks fail — resolve locally before pushing.

3. **Title & Body Extraction**:
   - **Spec PR**: derives clean title (`spec(<slug>): <title>`) and embeds proposal intent.
   - **Impl PR**: derives title (`impl(<slug>): <title>`) and embeds completed tasks, TDD evidence, and spec intent.

4. **Smart Staging & Commit**:
   - Instead of a blind `git add -A`, `asdlc pr` applies a deterministic safety filter:
     - Automatically skips untracked sensitive credentials (`.env*`, `*.pem`, `*.key`, `*.p12`, secrets).
     - Automatically skips crash dumps and logs (`*.hprof`, `*.dmp`, `core.*`, `*.log`).
     - Automatically skips oversized untracked binaries (`> 50MB`).
     - Emits visible `[WARN]` diagnostics without breaking unattended automation.
     - Safely stages legitimate tracked edits and untracked code/spec files, commits with standard prefix, auto-creates a private GitHub repository if `origin` is missing (under `git.org` / `--org` if set, otherwise personal account) and pushes `<targetBranch>`, then pushes the feature branch to `origin`.

5. **Creation Strategy & Self-Healing Label Guarantee**:
   - **JIT Label Provisioning**: Before creating or editing the PR, `asdlc pr` provisions required governance labels on remote (`asdlc:spec-review` + `spec` or `asdlc:impl-review` + `impl`).
   - **Tier 1 (CLI)**: Executes `gh pr create` with both labels (`--label asdlc:spec-review,spec`). If a PR for the branch already exists, detects it and runs `gh pr edit --add-label` to ensure labels are attached.
   - **Tier 2 (Direct REST API)**: Pre-creates labels via GitHub API and attaches them to the PR issue.
   - **Tier 3 (Browser Fallback)**: Generates a 1-click comparison URL pre-filled with branch and label query parameters.
