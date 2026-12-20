---
name: asdlc-apply
description: "Execute Stage 5 of Agentic SDLC: guard verification followed by strict task-level TDD loop (Red -> Green -> Refactor -> Evidence -> Converge) from tasks.md. Defaults to local-only implementation; auto-PR is permitted only with explicit delegation via --auto-pr."
---

# /asdlc:apply - Task-Level TDD Implementation Engine

This skill executes **Stage 5 (Apply)** of the Agentic SDLC. It enforces strict task-level Test-Driven Development (TDD) and the Converge protocol.

---

## The TDD Principle

> **No production code is written without a prior failing test.**
> Marking a task complete without captured test evidence is a verification blocker.

---

## Workflow Sequence

### Step 1: Run Apply (V2 DAG Runner or V1 Guard-Only)

- **V2 DAG Runner (Default when `proposal.md` has `## Impact` + Spec ACs or `.sdd/changes/<CHANGE_ID>/tasks.yaml` exists):**
  Run without `--guard-only` (`asdlc go` is an alias for `asdlc apply`):
  ```powershell
  asdlc apply <CHANGE_ID> [--auto-pr] [--runner-mode guided|goal] [--concurrency <N>] [--target-branch <ref>] [--org <org>]
  asdlc go <CHANGE_ID> [--no-auto-pr] [options]
  ```
  `asdlc apply` / `asdlc go` verifies the apply guard (`approvedSha`, `specSha`, tamper defense), compiles `.sdd/changes/<CHANGE_ID>/tasks.yaml` automatically if absent, and executes the worktree-isolated DAG + TDD + independent review loop (`runner.harness` / `runner.review.harness`). (V2 omits `--agent` because the CLI drives the runner directly without `requireAgentRuntime`.)
  - If `asdlc apply` exits `0` at a `guided` checkpoint (`checkpoint_wave_completed`, `checkpoint_pre_review`, or `risk_escalated_to_guided:*`), summarize the checkpoint state and resume with the same command when ready — **do NOT** start a duplicate manual TDD loop.

- **V1 Guard-Only / In-Session TDD or PR Triage (`--guard-only` / `--from-pr`):**
  When running in-session serial TDD (legacy V1 changes without `## Impact`/ACs) or PR review triage (Workflow B), pass `--guard-only` (or `--from-pr`):
  ```powershell
  asdlc apply <CHANGE_ID> --guard-only [--auto-pr] [--target-branch <ref>] --agent
  ```

`asdlc apply` deterministically verifies Git-anchored preconditions:
1. **Target Branch Approved Commit (`approvedSha`)**: Confirms that a commit touching the locked paths (`proposal.md` and `specs/**`) is physically merged into the target branch (`main` or `origin/main`).
2. **Change State Machine (`ready_for_impl`)**: Confirms `.openspec.yaml` has been transitioned to `status: ready_for_impl` (via `asdlc approve <ID>`).
3. **Spec Fingerprint Integrity (`specSha`)**: Verifies that the declared `specSha` in `.openspec.yaml` exactly matches the `approvedSha` on the protected branch.
4. **Working Tree Tamper Defense**: Ensures that locked spec files (`proposal.md`, `specs/**`) have no uncommitted local modifications.
5. **PR Authority Delegation (IDE Host vs CLI `goal` Mode)**:
   - **IDE Host Mode (`--guard-only --agent`)**: By default, operates in **local-only mode** (`autoPr: false`). Supplying `--auto-pr` explicitly delegates authority to automatically create an Implementation PR after verification passes (persisted to `.openspec.yaml`).
   - **CLI `goal` Mode (`--runner-mode goal`)**: Automatically verifies, creates a missing `origin` remote repo (`git.org` / `--org` or personal account), and opens the Implementation PR by default once all tasks and independent review pass (pass `--no-auto-pr` to keep local-only).

- If `asdlc apply` fails: **STOP immediately**. Follow the provided hint (e.g. merge Spec PR or run `asdlc approve`).
- If `asdlc apply` succeeds: Proceed to Step 2.

> [!NOTE]
> **Governance Level & Single PR Flow (Track B: L0 / L1)**:
> For changes evaluated as `level: L0` or `level: L1` (under `supervised` or `auto` without `spec-first` override), separate Spec PR and `asdlc approve` are **waived**. `asdlc apply` immediately unblocks local TDD implementation, automatically transitions status to `ready_for_impl` in-place, and allows source code and spec delta to be submitted together in a Single PR. (In `supervised` mode, human Lead sign-off occurs at the single PR merge).


### Step 2: Read `tasks.md` and Ground Context
1. Open and read `openspec/changes/<CHANGE_ID>/tasks.md`.
2. Inspect the spec requirements in `openspec/changes/<CHANGE_ID>/specs/**/*.md` to understand the acceptance criteria (`AC<n>`) and required test mappings (`(test: <path>)`).
3. Identify the next unchecked task (`- [ ]`).
4. **Sync to Host Todo UI**: Run `asdlc status <CHANGE_ID> --json` and inspect `.tasks` (`[{ id, text, done, verified, section }]`). If `.tasks` is missing or empty, or your host has no native Todo/Plan tool, skip silently without failing or inventing tasks. Otherwise send the **full list** to your host's native tool using the mapping below (first `done: false` → `in_progress`, remaining `done: false` → `pending`):
   - **Claude Code (`TodoWrite`)**: `{ content: text, status: 'pending' | 'in_progress' | 'completed', activeForm }`
   - **OpenCode (`todowrite`)**: `{ id, content: text, status: 'pending' | 'in_progress' | 'completed', priority: 'medium' }`
   - **Codex (`update_plan`)**: `{ plan: [{ step: text, status: 'pending' | 'in_progress' | 'completed' }] }`
   - **Antigravity (`update_steps`)**: `{ title, status: 'pending' | 'in_progress' | 'done' }` (note `done`, NOT `completed`; summarize each `title` to 2–6 plain imperative words without task IDs or code identifiers; group by `section` if > 12 tasks or pad with guard/verify steps if < 3 so count stays within 3–12).

### Step 3: The Task-Level TDD Loop (Per Task)

For every task in `tasks.md`, execute this exact 5-phase loop:

#### Phase A: RED (Write the Failing Test)
1. Write or expand the unit/integration test in the target test file.
2. Run the repository test command (e.g., `npm test`, `pytest`, `go test`).
3. **Assert Failure:** Verify that the test fails for the *expected* reason (e.g., function not found, assertion mismatched).
4. If the test passes before implementation: the test is invalid or redundant. Fix the test until it accurately tests the unwritten feature.

#### Phase B: GREEN (Implement the Minimum Code)
1. Implement the minimal code required to satisfy the failing test.
2. Do not write anticipatory code or unrequested abstractions.
3. Run the test command again.
4. **Assert Pass:** Verify that the test now passes cleanly (`Exit Code: 0`).

#### Phase C: REFACTOR & CONVERGE
1. Clean up implementation, adhere to repo standards, remove dead code.
2. **Left-Shift Quality Rules (Mandatory before marking a task complete)**:
   - **Negative / Boundary Coverage**: Every AC test must exercise the **changed production code** (never a stub or mock of the SUT) and assert at least one failure, disabled, or boundary path (not merely "no `AttributeError`" or `isinstance(..., list)`).
   - **10-Second Mutation Sanity Check**: Verify mentally (or by quick toggle) that reverting your production change causes the new test to **FAIL**.
   - **Production Call-Site Wiring**: Whenever changing a tool/helper signature or behavior, grep its production callers and verify argument names, return types, and call semantics match end-to-end.
3. Re-run all existing tests to ensure no regressions.
4. **Converge Protocol:** If reality disagrees with the spec during implementation:
   - **Type A (Implementation error):** Write reproducing test, append fix task, remain in PR.
   - **Type B (Missing test):** Add missing test, remain in PR.
   - **Type C (Spec gap/conflict):** **STOP**. Never silently edit locked spec files (`proposal.md`, `specs/**`). Report `SPEC_GAP` to the user and approver.
   - **Converge Todo Re-Sync:** Whenever Type A or Type B appends a new task to `tasks.md`, immediately re-read `asdlc status <CHANGE_ID> --json` and send the full updated `.tasks` list to your host's native Todo tool (skip silently if `.tasks` is absent) so newly converged tasks appear immediately.

#### Phase D: Record Evidence & Check Box
1. Under the completed task in `tasks.md`, record the test run command and output:
   ```markdown
   - [x] 1.1 [TEST] Add failing test for AC1 (`test/feature.test.js`)
     - verify: `npm test` -> PASS (test/feature.test.js: 3 passed)
   - [x] 1.2 [IMPL] Implement minimal code for AC1
     - evidence: `npm test` -> PASS (all 35 passed)
   ```
2. Mark the checkbox `- [x]`.
3. Send the full updated task list to your host's native Todo/Plan tool using the Step 2 schema mapping (`done` on Antigravity `update_steps`, `completed` on `TodoWrite`/`todowrite`/`update_plan`).

---

### Special Guidance: Web & Mobile Applications (UI Design Tasks)

> [!IMPORTANT]
> **Is UI Design required or nice-to-have for Web/Mobile apps?**
> **Verdict: It is ESSENTIAL (Required in `tasks.md`), not a nice-to-have.**

When a change introduces or modifies user-facing interfaces (web, mobile, or desktop):
1. **Design Foundation Must Precede Logic**:
   Never jump directly into business logic or raw HTML/JSX. Skipping UI design creates unstyled, disjointed MVPs that violate usability and require costly refactoring.
2. **Decompose UI Work into Explicit `tasks.md` Tasks**:
   For any change touching frontend views, `tasks.md` should structure tasks into three progressive tiers:
   - **Tier 1 · [UI/DESIGN] Visual & Token Scaffolding**:
     Establish or update design tokens (colors, typography, spacing, CSS variables, dark/light theme), responsive layout containers, and navigation hierarchy.
   - **Tier 2 · [UI/COMPONENTS] Interactive Component States**:
     Build reusable components with all mandatory states: **Empty**, **Loading**, **Error**, and **Success/Data-bound**. Validate via component render tests or visual snapshots.
   - **Tier 3 · [LOGIC/INTEGRATION] State & API Wiring**:
     Wire state stores, API clients, forms, and business logic with unit & E2E integration tests fulfilling the spec's ACs.

---

### Step 4: Run Local Verification Check
Once all tasks in `tasks.md` are checked and evidenced, run `asdlc verify <CHANGE_ID>` locally:

```powershell
asdlc verify <CHANGE_ID>
```

Verify that all checks pass:
- `approved-spec`
- `flow-state`
- `tasks-complete`
- `test-presence` (diff contains tests alongside source code)
- `anti-test-weakening` (no deleted or newly skipped tests)
- `test-fidelity` (no mock-only tests importing zero production modules)
- `spec-symbol-grounding` (cited production paths exist and source code is touched)
- `scope-creep-guard` (no undeclared shared config/workflow/governance modifications)
- `tdd-evidence` (tasks have valid verification statements/evidence)
- `BDD + acceptance criteria`
- `openspec-validate`

If any check fails, resolve the issue locally within the TDD loop and re-run `asdlc verify <CHANGE_ID>`.

#### Pre-Flight Ownership Note (Before Opening PR)
Do not duplicate pre-flight reviews across stages: `asdlc-pr` owns the single **Subagent Empirical Pre-Flight** right before pushing (or run it once here only when `--auto-pr` is active, and skip repeating it in `asdlc-pr`).

---

### Step 5: Implementation Complete & Submission Protocol (Dual-Mode Authority)

Once all tasks in `tasks.md` are marked complete with captured evidence and local `asdlc verify <CHANGE_ID>` passes (all verification gates exit 0), determine the submission path based on explicit authority:

#### Path A: Default Local Mode (Safe Default, `autoPr: false` or unspecified)
> [!CAUTION]
> **Stage Boundary Guard — No Automatic PR Creation by Default**:
> `asdlc-apply` is strictly the **local implementation engine** (Stage 5).
> **NEVER automatically push commits to origin or open a Pull Request during `apply` by default.**
> Pushing code to a remote repository and opening a PR is a public, collaborative action with team-wide visibility, git ref mutation, and CI compute costs.
>
> In default mode, an agent executing `apply` must NEVER run `asdlc pr` or `git push` on its own.

1. Summarize completed tasks and verification results for the developer.
2. Inform the developer that the implementation is verified locally and ready:
   > "🎉 Implementation complete! All tasks in `tasks.md` are implemented with TDD evidence, and all local verification checks passed.
   > When you are ready to open the Implementation PR, run:
   > `asdlc pr <CHANGE_ID> <targetBranch>` (or trigger `/asdlc:pr`)."

#### Path B: Explicit Delegation Mode (`--auto-pr` or explicit intent)
> [!TIP]
> **Authorized Agent Delegation Channel**:
> When the user has explicitly authorized automatic PR creation (via `asdlc apply <CHANGE_ID> --auto-pr`, `autoPr: true` in `.openspec.yaml`, or explicit user prompt instructions):
>
> 1. Confirm that `asdlc verify <CHANGE_ID>` exited 0 with all verification checks passing cleanly.
> 2. The agent is authorized to automatically open the Implementation PR via:
>    ```powershell
>    asdlc pr <CHANGE_ID> <targetBranch>
>    ```
> 3. Provide the resulting PR link to the user and announce readiness for AI / Human Implementation Review.

---

## Workflow B: Autonomous PR Review Feedback Loop (`asdlc fix <PR>` / `--from-pr`)

When the user asks to fix PR review comments (e.g., `"fix comments on PR #44"` or `/asdlc-fix 44`), prefer the unified `asdlc fix 44 --agent` (auto-detects Spec vs Implementation PR and change ID). Legacy direct form: `/asdlc:apply <CHANGE_ID> --from-pr 44`. Execute the 4-way semantic triage protocol:

1. **Fetch & Triage Unresolved Threads**:
   ```powershell
   asdlc fix <PR_NUMBER> --agent
   # legacy: asdlc apply <CHANGE_ID> --from-pr #<PR_NUMBER> --agent
   ```
   This fetches GraphQL `reviewThreads`, PR comments, and `reviewDecision`, and computes the current round (`Round <N> of 3`) from `<!-- asdlc:review-round:<N> -->` anchors and `(ref: #PRRT_...)` commit trailers.
2. **Execute Per-Category Actions**:
   - **`SUGGESTION_BLOCK` (Category B)**: Apply the exact ```suggestion diff, run tests, commit with `fix(review): <summary> (ref: #<threadId>)`, and resolve the thread with the commit SHA.
   - **`ACTION_REQUIRED` (Category A)**: Enter the TDD loop (add/update test assertions, fix implementation, run `asdlc verify <CHANGE_ID>`), commit with `(ref: #<threadId>)`, and reply with the commit SHA before resolving.
   - **`INFORMATIONAL_QUESTION` (Category C)**: Formulate a technical answer grounded in `design.md` / `specs/**` and reply directly to the thread. **Do NOT mutate code and do NOT resolve the thread.**
   - **`NON_ACTIONABLE` (Category D)**: Safely ignore pure praise/acknowledgments without empty commits.
3. **Constitutional Guard (`SPEC_CONFLICT` / Disputed Threads)**:
   - If a review comment contradicts the locked (`specSha`) specification in `proposal.md` or `specs/**`:
   - **STRICTLY FORBIDDEN** from editing locked specs or self-resolving the thread (`Player != Referee`).
   - Reply citing the exact approved spec section, leave the thread **unresolved** (`disputed: true`), and attach the `asdlc:needs-human-arbitration` label so the human Tech Lead arbitrates.
