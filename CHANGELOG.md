# Changelog

All notable changes to `@akjamie/agentic-sdlc` are documented in this file.

## [2.8.1] - 2026-12-27 — Isolated Auto-Merge Archive PRs & Single-Session Fixes

### Fixed
- **Isolated archive PRs with always auto-merge (`src/commands/archive.js`)**: `asdlc archive` (and `auto-archive` inside `asdlc new`) no longer commits directly to protected target branches. It now creates an isolated `chore/archive-<slug>` branch from `origin/<targetBranch>` (resolved from explicit `--target-branch` -> `.openspec.yaml` `targetBranch` -> default branch), enforces a strict `openspec/**` / `AGENTS.md` allowlist, opens a PR targeting that exact `targetBranch`, and always attempts auto-merge for any risk level (L0–L3) using `--match-head-commit` (falling back to `--auto` when required status checks are pending).
- **Single-session `evidence-binding` and `review-credential` fixes (`src/commands/verify.js`)**:
  - Prefer DAG ledger validation only when both `runner-events.jsonl` and `tasks.yaml` exist; otherwise validate `single-session.json` (still fail-closed when neither `tasks.yaml` nor `single-session.json` is present).
  - Allow a metadata-only suffix commit between `ss.headSha` and `HEAD` when the diff touches only `.sdd/changes/<slug>/**` or `openspec/changes/<slug>/.openspec.yaml`.
- **`spec/*` branch protection (`src/run/single-session.js`)**: `ensureSingleSessionBranch` now switches off `spec/*` branches into `impl/<slug>` before running single-session implementation.

## [2.8.0] - 2026-12-26 — Default Single-Session Runner (3–4x Faster Inner Loop)

### Added
- **Single-session change runner (`src/run/single-session.js`)**: executes all tasks for a change in **one continuous in-place harness session** with `buildScopeContextDigest`, `tasks.md`, locked specs, and Impact scope injected up front, eliminating per-task cold starts and repeated `read`/`grep` loops.
- **Safety guards in single-session mode**:
  - Feature-branch guard (`ensureSingleSessionBranch`): switches to `impl/<slug>` when starting on `main`/`master`/`v2`/detached/`targetBranch`.
  - Locked-spec guard (`restoreLockedSpecFiles`): reverts accidental edits to `proposal.md`, `specs/**`, and `.openspec.yaml` before committing.
  - Deterministic trusted test execution + up to 2 `goal`-mode repair rounds reusing the warm session ID.
  - Deterministically checks off `tasks.md` before `runReviewFixLoop` so `tasks-complete`, `tdd-evidence`, and `review.headSha` align.
  - Emits `.sdd/changes/<slug>/single-session.json` evidence verified by `asdlc verify` (`evidence-binding` and `review-credential`).
- **`--strict-tdd` opt-in flag** on `asdlc apply`: runs the legacy task-by-task DAG runner (also selected automatically for L3, `--worktree`, `--no-in-place`, and `--concurrency > 1`).

### Changed
- **`asdlc apply` / `asdlc go` now default to single-session mode** for L0 / L1 / L2 serial in-place runs, with `--auto-pr` (and `goal`-mode auto-PR default) wired directly through `createPR`.

## [2.6.4] - 2026-12-21 — PR Fix Impact-Scope Guard & Transactional Rollback

### Fixed
- **`asdlc fix <PR>` respects the change's Impact envelope**: structured advisory/major findings that explicitly reference paths outside `proposal.md` Impact paths (for example `.github/workflows/ci.yml`) are now deferred with a visible `DEFERRED` warning and `outOfEnvelopePaths`/`fixable: false` in triage JSON, instead of being sent to the fix harness and later failing `verify` with `scope-creep-guard`.
- **Out-of-envelope edits are reverted before commit**: the PR-fix prompt includes Allowed Scope and asks the harness not to commit; `revertOutOfScopeFixPaths` restores any outside-Impact tracked/untracked edits before commit so verification only runs on in-envelope changes. Deferred findings are listed in the PR summary comment as requiring a spec/Impact update or follow-up PR.
- **Transactional PR fix**: review/verify/push failures now roll back the local PR branch/working tree to `preFixHead`; a failed attempt no longer leaves unpushed `(ref: #...)` commits that suppress the next retry's triage.
- **Local-ahead guard**: `asdlc fix` refuses a local branch ahead of the remote PR head (`PR_FIX_LOCAL_AHEAD`) to prevent contaminated retries.
- **Goal-mode verify auto-repair**: after PR-fix verification fails on repairable code/test/lint gates, goal mode invokes the harness once to repair them (within Impact scope), re-runs independent review, and re-verifies. Governance/scope/approval gates (`scope-creep-guard`, `human-gate`, `risk-escape`, `evidence-binding`, `approved-sha`) are never auto-repaired.

## [2.6.3] - 2026-12-21 — Fix Advisory Findings from Structured Review Summaries

### Fixed
- **`asdlc fix <PR>` now handles pending advisory/major findings from APPROVE review summaries**: structured `<!-- asdlc:review-round:N -->` comments with verdict APPROVE are still excluded from `topComments` / `requiresFixCommit` (so automatic APPROVE flows never trigger fix loops), but their `Major Findings (Introduced)` and `Advisory Notes` sections are now extracted into `triage.advisoryFindings` / `triage.advisoryComments`. Explicit `asdlc fix <PR>` includes those advisory findings as fix targets; legacy `apply --from-pr` auto-fix behavior is unchanged.
- Triage human output reports the advisory finding count and lists each finding; `--dry-run --json` exposes `advisoryFindings` and `advisoryComments` in triage JSON.

## [2.6.2] - 2026-12-21 — Generic Task-Scoped Test Plan & Transient Harness Retries

### Fixed
- **Escalated single-PR metadata is no longer lost or misreported**: in-place task cleanup (`git checkout -f`) previously discarded uncommitted `applyGuard` / verification metadata (`status`, `targetBranch`, `escalatedInImpl`, risk files). `runChangeDag --in-place` now snapshots and restores pre-run change metadata.
- **Single-PR topology no longer depends on the mutable `status` field**: `applyGuard` and `resolveTopology` recognize an in-implementation escalation from `escalatedInImpl` or the hash-chained risk history (`new`/`spec` at L0/L1 → `impl` at L2+). Fixes the misleading `NOT_APPROVED` ("open a Spec PR ... and merge it before implementing") error when running `asdlc fix <impl-pr>` on an escalated in-place single-PR Implementation PR. `NOT_APPROVED` hints now also distinguish the case where an Implementation PR already exists.
- **Task-level Red/Green test planning is now workspace/module-aware**: the runner derives a task-scoped plan from the committed tree instead of blindly reusing a project-level `test.runner` that may only cover another workspace. Changed test files are grouped by nearest workspace/module manifest (`package.json`, `go.mod`, `pyproject.toml`, `Cargo.toml`, Gradle/Maven) and each group runs from its own workspace directory (e.g. `npm run test:unit -- test/foo.test.ts`, `go test ./pkg/x`, `pytest tests/test_x.py`). Multi-workspace tasks produce multiple steps with aggregated structured reports. This fixes the failure where a rules-only policy runner made tests in another workspace pass at the Red commit.
- **Accurate Red-phase diagnostics**: passing tests at the Red commit are reported as `invalid_red_report:tests_passed` (instead of misleading `not_assertion_failure`); an explicit trusted-runner workspace scope that does not cover changed test files is reported as `invalid_red_report:runner_scope_mismatch` with the uncovered files. Red-heal prompts now explain both cases.
- **Goal supervisor diagnostics**: supervisor harness invocations now persist `goal-supervisor-r<N>.log` so stalls/failures are diagnosable.

### Added
- **Generic project-owned task runner contract**: optional `.sdd/policy.yaml` `test.task_runner` template with `{workspace}`, `{files}`, `{repo_files}`, and `{runner}` placeholders lets projects express custom conventions without hardcoding them in the tool.
- **Transient harness retries**: stalled streams and WebSocket/transport failures retry with a fresh session up to `runner.transient_retries` (default `3`, i.e. initial attempt + 3 retries) and archive per-attempt logs (`.attempt-N.log`). Applied to task execution (including red-heal/self-heal), the goal supervisor, and the planning harness (default stall retries raised to `3`). Deterministic failures, quota/rate-limit errors, aborts, and hard timeouts are never retried.
- Multi-step trusted test execution with aggregated TAP/JUnit/JSON/node-spec/unstructured reports in `runTrustedTestInWorktree`.

## [2.6.1] - 2026-12-20 — Slim `asdlc fix` Parameter Surface

### Changed
- **Lean `asdlc fix` surface**: visible options are now only `--dry-run`, `--json`, `--change <ID>`, and `--verbose`. Advanced escape hatches (`--type`, `--fix`/`--no-fix`, `--resolve-thread`/`--commit`/`--reply`/`--dispute`, `--harness`, `--model`, `--runner-mode`, `--agent`, `--repo-root`) remain accepted but hidden from help; `--no-fix` now behaves as an alias of `--dry-run`. Legacy `new/apply --from-pr` commands keep their full flag set.
- Documentation and `/asdlc-fix` skill/command updated to the minimal command surface.

## [2.6.0] - 2026-12-20 — Unified `asdlc fix <PR>` for Spec & Impl Review Comments

### Added
- **`asdlc fix <PR>` — one command for PR review feedback**: accepts `57`, `#57`, or a PR/MR URL; auto-detects Spec vs Implementation PR (labels -> title -> branch -> `.openspec.yaml` -> change state) and resolves the change ID (`.openspec.yaml` `prUrl` -> PR head branch `spec/`, `impl/`, `asdlc/int/<slug>/run-*` -> PR title `spec(<slug>)`/`impl(<slug>)`).
  - Spec PR -> spec auto-fix flow (`syncSpecFromPr`): standalone terminals amend spec artifacts, lint, commit, push; agent/JSON contexts stay triage-only.
  - Implementation PR -> impl review-fix flow (`executeApply --from-pr`): goal-mode standalone fix/verify/push/thread-resolve; agent/JSON contexts stay triage-only.
  - Explicit overrides: `--change <ID>`, `--type spec|impl`, `--dry-run`, `--json`, `--no-fix`, `--fix`, `--resolve-thread`, `--reply`, `--dispute`, `--harness`, `--model`, `--runner-mode`, `--verbose`, `--quiet`.
  - Merged PRs are refused with stage-aware next steps: merged Spec PR -> `asdlc approve <ID>`; merged Impl PR -> `asdlc archive <ID>`; closed unmerged PRs -> `PR_CLOSED`.
  - Legacy `asdlc new <ID> --from-pr <PR>` and `asdlc apply <ID> --from-pr <PR>` remain fully supported.
- **Forge metadata**: GitHub/GitLab adapters now expose PR `title`, `labels`, and `url` in `fetchThreads` for auto-detection.
- **Discoverability**: `asdlc pr` prints `review feedback: asdlc fix <N>` after creating a PR; `asdlc status <ID>` prints recorded PR URL/type and the exact `asdlc fix <N>` command (human and `--json`); `asdlc --help` lists `asdlc fix <PR>`.
- **IDE assets**: new `/asdlc-fix` slash command and `asdlc-fix` skill (bundled assets + `.agents` copy) route agents to the unified command.
- **`--fix` / `--no-fix` on `asdlc apply --from-pr`** for explicit override of the impl review-fix loop.

### Changed
- Error hints across spec/impl review-fix flows now point to `asdlc fix <PR>`.
- Documentation updated (`README.md`, `docs/usage.md`, `docs/operating-model.md`, `docs/v2-dag-runner.md`).

## [2.5.2] - 2026-12-20 — Quiet Git Push in TUI

### Fixed
- **No raw `git push` dump in TUI**: `asdlc pr` and the `asdlc go` auto-PR / PR-fix flows now capture `git push` stdio instead of inheriting it. Default output keeps only the compact TUI lines (`• pushing branch ...` → `✓ pushed branch ...`); transport progress, ref listings, and GitHub's "Create a pull request" hint no longer leak into the terminal.
- **Compact push failures**: failed pushes surface a single-line reason (e.g. `fatal: ... does not appear to be a git repository`) with one retry, instead of a multi-line raw git error.
- **`--verbose` expansion**: `asdlc pr --verbose` / `asdlc go --verbose` expands the captured push transport summary; `asdlc pr` now registers `--verbose` and `--quiet`.
- `ensureOriginRemote` (`gh repo create` / initial push) also captures output to keep auto-created-remote flows TUI-clean.
- Added regression test covering default-silent push, `--verbose` expansion, and compact failure output.

## [2.5.1] - 2026-12-20 — Merged-PR Guard & Approval Target Sync

### Fixed
- **`asdlc new --from-pr` refuses merged/closed PRs**: forge adapters now expose PR `state`, `mergedAt`, `isDraft`, and `baseRefName`; `syncSpecFromPr` fails closed with `PR_ALREADY_MERGED` (hint: fetch/switch target + `asdlc approve`) or `PR_CLOSED`, without invoking the harness, committing, or pushing to a merged PR branch.
- **`asdlc approve` syncs target branch automatically**: fetches `origin/<target>`, switches a clean checkout to the target branch, and fast-forwards stale local target to the remote merge commit before checking merged-spec evidence. Fails closed with `APPROVE_DIRTY_WORKTREE` / `APPROVE_TARGET_DIVERGED` / `APPROVE_TARGET_SYNC_FAILED`; when the spec is not merged yet it does not switch branches.
- Added regression tests for merged-PR refusal and stale `origin/main` approval flow.

## [2.5.0] - 2026-12-20 — Spec PR Review Auto-Fix & Preflight TUI Cleanup

### Added
- **`asdlc new <ID> --from-pr <PR>` now actually fixes actionable spec review findings**:
  - Standalone terminal runs default to invoking the configured planning harness to amend only `openspec/changes/<ID>/` (`proposal.md`, `specs/**`, `design.md`, `tasks.md`, `clarifications.md`), refresh native `tasks.md`, run quiet lint preflight with bounded self-heal, commit, and push the spec branch.
  - New flags `--fix` (force harness fix) and `--no-fix` (triage/print only).
  - Agent-session (`--agent` / AI runtime) and `--json` modes remain read-only: they print actionable findings/structured JSON for the agent/user to amend.
  - Fails closed on dirty worktree, wrong PR head branch, stale local HEAD, or out-of-scope edits outside the change directory.
- **Actionable TUI triage**: prints round, actionable finding count, full-enough finding summaries, and next step instead of a single truncated comment line.

### Fixed
- **No raw lint JSON dump in preflight**: `new --from-pr` (normal and `--json`) captures lint results silently; `--json` emits exactly one machine-readable JSON object; normal output uses compact TUI lines and only expands failed gates.
- **`apply --from-pr` verification preflight**: captures verify results silently and renders compact TUI/failure gate report instead of duplicating raw gate output.
- **Planner lint preflight**: respects `--json`/`--quiet` when running lint after spec authoring/repair.

## [2.4.0] - 2026-12-20 — Merged Auto-Archive, Review Reminders & TUI-Consistent Preflight

### Changed
- **Merged changes auto-archive by default**: `asdlc new` now auto-archives completed changes already merged into the source branch, commits the archive output, and logs the archived slugs + commit SHA. `--no-archive-merged` keeps the fail-closed `PENDING_ARCHIVE` gate; `--archive-merged` remains a compatibility alias.
- **Unmerged ready-for-review reminder only**: open non-draft PRs (or explicitly `ready_for_review` changes) print a reminder with PR number/URL and are never archived or blocked. Draft / in-progress changes stay quiet; closed-unmerged PRs are called out for manual attention; offline state is marked `state unverified`.
- **Status portfolio**: shows `Ready for review` reminders and `Archive pending` with auto-archive guidance; `status --json` includes `readyForReview` and `archivePending`.
- **Preflight TUI**: `asdlc new` preflight now prints one compact TUI line by default (`✓ preflight passed · source origin/main@<sha> ...`), a structured checklist with `--verbose`, and stays silent in `--quiet`/`--json`.
- **PR pre-flight output**: `asdlc pr` captures lint/verify results and prints one compact pre-flight line on success; failures expand compactly via the shared gate report, and `--verbose` expands all checks. No more duplicate verify report + PR summary lines.
- **PR metadata stays clean**: `asdlc pr` commits `.openspec.yaml` metadata updates (`targetBranch`, `lastPrType`, `prUrl`) and pushes the branch when a remote exists, instead of leaving dirty metadata in the checkout.

## [2.3.0] - 2026-12-20 — Auto-Merge Matrix, Goal/Auto Defaults & Truthful Mode Semantics

### Added
- **Auto-merge eligibility matrix (`src/commands/pr.js`, `test/auto-merge.test.js`)**:
  - Only `workflow.mode=auto` + `runner.mode=goal` + L0/L1 + AI-only approval + non-escalated + non-low-confidence can enable GitHub auto-merge.
  - `auto+guided`, `supervised+goal`, `spec-first+goal`, spec PRs, L2/L3, escalated, low-confidence, and human-review-required changes never auto-merge.
  - When eligible, `asdlc pr` runs `gh pr merge <N> --auto --merge|--squash|--rebase` (relies on GitHub required checks/merge queue; no force merge).
  - New flags: `asdlc pr --runner-mode`, `--auto-merge`, `--no-auto-merge`, `--merge-method`.
- **Runner mode metadata (`src/commands/apply.js`)**: apply records effective `runnerMode` in `.openspec.yaml` so later `asdlc pr` calls preserve the auto+goal-only auto-merge boundary.

### Changed
- **Built-in defaults**: `runner.mode` now defaults to `goal`; `workflow.mode` now defaults to `auto`; `deriveGovernance()` defaults to `auto`. Explicit `guided` / `supervised` / `spec-first` modes and repo policy floors still override.

## [2.2.9] - 2026-12-20 — Self-Explanatory `sourceBranch` / `targetBranch` Naming

### Changed
- **Branch terminology (`src/lib/preflight.js`, `src/commands/new.js`, `src/commands/pr.js`)**: replaced ambiguous `--base`/`base*` metadata with explicit source/target naming:
  - `asdlc new --source-branch <ref>` (env `ASDLC_SOURCE_BRANCH`, policy `branching.source_branch`; `base_branch`/`ASDLC_BASE_BRANCH` retained as legacy fallback).
  - `.openspec.yaml` records `sourceBranch`, `sourceRef`, `sourceSha`; PR merge target remains `targetBranch`.
  - `asdlc pr --target-branch <branch>` added (positional `[targetBranch]` remains compatible) to explicitly specify the PR merge target.
  - Preflight log/errors now say `source branch` (`SOURCE_BRANCH_AHEAD`, `SOURCE_BRANCH_SYNC_FAILED`).

## [2.2.8] - 2026-12-20 — Explicit Base Contract & Remote-Synced Branching

### Added
- **Base branch contract (`src/lib/preflight.js`, `src/lib/git.js`, `src/commands/new.js`)**:
  - `asdlc new --base <ref>` and repo policy `branching.base_branch` (`.sdlc/policy.yaml` / `.sdd/policy.yaml`) + `ASDLC_BASE_BRANCH`.
  - Remote default branch resolved dynamically from `refs/remotes/origin/HEAD` instead of hardcoding `main`/`master`.
  - New changes record `baseBranch`, `baseRef`, and `baseSha` in `.openspec.yaml`.
  - Feature branches (`spec/<slug>`, `impl/<slug>`) are created explicitly from the resolved base branch.

### Fixed
- **Stale local base prevention**: standalone `new` preflight fetches the base from `origin` when available, fast-forwards a strictly-behind clean base, and fails closed (`BASE_BRANCH_AHEAD` / `BASE_BRANCH_SYNC_FAILED`) instead of silently branching from a stale or diverged local default branch.

## [2.2.7] - 2026-12-20 — PR Comment Fix Branch/Head Safety & Protected Path Restore Guard

### Fixed
- **Wrong-branch / mid-run branch-switch corruption in `--from-pr` goal mode (`src/commands/apply.js`, forge adapters)**:
  - Forge `fetchThreads` now returns `headRefName` and `headRefOid` (GitHub GraphQL + GitLab MR).
  - `asdlc go <ID> --from-pr <N>` verifies the current branch matches the PR head branch and local HEAD includes the remote PR head commit before invoking the fixer (`PR_FIX_WRONG_BRANCH` / `PR_FIX_HEAD_MISMATCH`).
  - After the fixer runs, asdlc verifies the branch did not change and HEAD still descends from `preFixHead` before restoring `openspec/` (`PR_FIX_BRANCH_CHANGED` / `PR_FIX_HEAD_DIVERGED`).
- **`restoreProtectedPrFixPaths` fail-closed (`src/commands/apply.js`)**: rejects stale/diverged `preFixHead`, no longer swallows `git rm`/`git checkout` failures, and verifies `openspec/` matches the pre-fix baseline with no leftover untracked files before continuing. Prevents accidental commits deleting active `openspec/changes/<id>` or staging archive output during PR comment fixes.

## [2.2.6] - 2026-12-20 — Truthful Status for Isolated Implementation & PR Pending

### Fixed
- **`asdlc status <ID>` (`src/commands/status.js`)**: now explicitly prints the implementation integration branch when it differs from the current checkout, review verdict/head SHA, and `PR: pending` when auto-PR/verify has not completed. `status --json` includes `dag.phase` and `dag.review`. This prevents the misleading "Ready to Verify" view when code lives in an isolated integration worktree rather than the current branch.

## [2.2.5] - 2026-12-20 — Archive Debt Gate, Archive Commit & Graph Ordering

### Added
- **Archive gate before `new` (`src/commands/new.js`, `src/commands/archive.js`)**: `asdlc new` now detects merged, task-complete changes still active on the base branch. Interactive terminals prompt to archive and commit (default `Y`); declining or non-interactive runs fail with `PENDING_ARCHIVE`; `--archive-merged` explicitly archives automatically. Unmerged/open PR changes stay active and are never auto-archived.
- **Pending archive visibility (`src/commands/status.js`)**: `asdlc status` warns when merged changes are pending archive.
- **`--archive-merged` option** on `asdlc new`.

### Fixed
- **Archive output is committed by default (`src/commands/archive.js`)**: `archive <ID>` and `archive --merged` create a `chore(asdlc): archive ...` commit; `--no-commit` remains available for debugging. Single-change archive requires merge completion on the resolved target branch (`ARCHIVE_NOT_MERGED` otherwise); `--merged` defaults to the resolved base branch instead of `HEAD`.
- **Graph freshness after archive commit**: Graphify refresh runs after the archive commit so `graphify-out/.asdlc_ref` binds to the new HEAD.

## [2.2.4] - 2026-12-20 — Auto-PR Verify Evidence Copy Fix

### Fixed
- **Auto-PR isolated workspace (`src/commands/apply.js`)**: `prepareAutoPrWorkspace` now copies compiled `.sdd/changes/<slug>/tasks.yaml` alongside the ledger into the temporary PR worktree. Previously `asdlc verify` in goal-mode auto-PR failed `evidence-binding` with `runner-events.jsonl exists but tasks.yaml is missing`.

## [2.2.3] - 2026-12-20 — Dirty-Worktree Metadata Path Parsing Fix

### Fixed
- **Preflight status parsing (`src/lib/preflight.js`)**: `listWorktreeChanges` now reads raw `git status --porcelain` output instead of the trimmed `git()` helper, preserving the leading status column on the first line. This fixes corrupted paths like `penspec/...` and ensures generated change metadata paths are correctly ignored by `asdlc go/apply` preflight.

## [2.2.2] - 2026-12-20 — Strict TDD Test-Edit Ordering Guidance

### Fixed
- **Task TDD prompt (`src/run/harness.js`)**: explicitly requires all test changes—including updates to existing tests/fixtures affected by a behavior change—to be included in the RED commit before GREEN, with no test-file commit after GREEN. This prevents `green_modified_test_files` retry loops caused by trailing test-fixture alignment commits.

## [2.2.1] - 2026-12-20 — Issue-derived Change Slug Fix

### Fixed
- **Meaningless placeholder change IDs (`src/commands/new.js`, `src/lib/cliutil.js`)**: Deferred intake placeholders (`External Issue Reference: ...`) are no longer used as issue titles or content for slug derivation. When explicit deferred intake is allowed (IDE/agent mode), the slug now uses the stable issue reference (e.g. `issue-6`) instead of values like `external-issue-reference-6` or `bundled-fallback`. Strict standalone intake still fails fast with `INTAKE_FETCH_FAILED`.

## [2.2.0] - 2026-12-20 — Workflow Safety, State Contracts & Truthful TUI

### Added
- **Execution preflight and strict issue intake (`src/lib/preflight.js`, `src/lib/intake.js`, `src/commands/new.js`, #107)**: standalone `asdlc new` now validates repository state and base branch before scaffolding; bare issue references are resolved against the repository `origin` remote; unresolved intake fallbacks are rejected by default with an explicit `--allow-deferred-intake` override.
- **Resumable isolated auto-PR (`src/commands/apply.js`, #107)**: auto-PR and verification run in an isolated temporary worktree without mutating the user checkout, preserve completed tasks/review state on failure, and expose structured `AUTO_PR_*` recovery errors.
- **State contracts and deterministic recovery (`src/lib/contracts.js`, `src/lib/policy.js`, `src/run/ledger.js`, `src/commands/doctor.js`, #108)**: schema validation for metadata, policy, intake, review credentials, and change state; fail-closed `POLICY_INVALID`; ledger schema validation and `phase.recorded` checkpoints; `asdlc doctor [changeId]` / `--change` diagnostics with `--fix` for deterministic `tasks.md` drift repair; stale review credential detection.
- **Truthful TUI and runtime telemetry (`src/lib/tui.js`, `src/run/harness.js`, `src/run/runner.js`, #109)**: event-derived current phase/step/tool progress, compact status without stale pending counts, pause phase/reason summary, streamed harness `step_start`/`tool_use`/`step_finish` progress, and merged `harnessStats` including steps, tools, `stepMs`, and `testMs`.
- **Harness runtime hardening**: stall heartbeat/watchdog with retryable `HARNESS_STALLED` classification, `opencode --standalone` session isolation, cumulative timeout budget/quota pause handling, and compact `--quiet` / `--verbose` output modes.
- **Improved change slug & DAG task generation**: issue titles/content derive meaningful English slugs; task generation, scope inference, and concurrency scheduling improvements.

### Fixed
- **Review and PR reliability**: ignore `APPROVE` summaries during PR comment fixes, guard protected paths, sync change metadata before independent review, parse fenced verdict blocks, pass complete review feedback to fix rounds, and raise git diff buffer limits for large diffs.
- **Integration and task recovery**: avoid duplicate per-task integration tests, preserve integration failure context/logs, prevent reverting pre-existing base commits on no-op merges, bind baseline test command hashes, and block artifact staging.
- **Planner robustness**: bound idle stalls, retry transient harness stalls with a fresh session, stop killing long reasoning steps, and clean up child processes on interruption.

## [2.1.0] - 2026-12-18 — Goal Mode Convergence & Recovery

### Added
- **Goal-mode dual loop (`src/run/runner.js`, `src/run/harness.js`)**: Added bounded DAG convergence, a no-progress circuit breaker, and shared-blocker supervision. Goal-mode TDD recovery validates Red commits and runs bounded test-failure repair rounds.
- **Stateless harness recovery (`src/run/harness.js`)**: Declared session-resume support per harness and pass prior changes to harnesses that cannot resume a session.

### Fixed
- **Supervisor safety (`src/commands/apply.js`)**: Run shared-blocker repairs in an isolated task worktree and merge them only after locked-path, Impact-scope, and trusted-test checks pass.
- **Goal DAG recovery (`src/run/runner.js`)**: Requeue downstream tasks using the latest ledger state after a blocked dependency is retried; pause with a clear reason when supervision fails or the no-progress breaker trips.
- **Harness repair context (`src/run/harness.js`)**: Preserve the configured environment across Red-phase and trusted-test self-heal invocations.

## [2.0.0-alpha.4] - 2026-12-15 — Greenfield Init & `git.org`

### Added
- **Automatic greenfield Git bootstrap (`src/commands/init.js`)**: `asdlc init` now automatically initializes `.git` (`main` branch), writes `.asdlc/` & `.sdd/` ignores into `.gitignore`, and creates an initial `HEAD` commit when absent so V2 branches and worktrees work out of the box on brand-new projects.
- **`git.org` global config (`src/lib/config.js`, `src/commands/config.js`)**: Added `asdlc config set git.org <org>` (`--org` / `ASDLC_GIT_ORG` / `git.org`) and printed a ready-to-run `gh repo create` tip during `asdlc init` when `origin` is not yet configured.

## [2.0.0-alpha.3] - 2026-12-14 — V2 Standalone `new` + M4 Guided Runner + Skills Parity

### Added
- **Standalone `asdlc new` (`src/commands/new.js`, `src/run/planner.js`, `src/commands/apply.js`)**: `asdlc new "<intent>"` now runs without an agent session — it scaffolds the change, drives the configured planning harness to author `proposal.md` (`## Impact`) / `specs/**` / `clarifications.md` / `tasks.md`, and resolves `- [OPEN]` clarifications over a bounded loop (`--plan-rounds`, default 3). `.sdd/changes/<ID>/tasks.yaml` is compiled deterministically at `asdlc apply <ID>` start when absent, keeping `new` focused purely on Spec authoring. New `--harness`, `--model`, `--plan-rounds` options; in-agent and `--scaffold-only` behaviour is unchanged.
- **M4 guided checkpoints (`src/run/runner.js`, `src/commands/apply.js`)**: `guided` runs pause at wave boundaries (`runner.checkpoint_every`, default 1) and once before independent review, returning `pausedReason` (`checkpoint_wave_completed` / `checkpoint_pre_review`) with exit code `0` and a resume hint. A paused checkpoint is not a failure.
- **M4 runtime risk escalation**: `goal` runs re-assess mid-run risk (effective level ≥ L2, low confidence, `mandatory_human_review`, or diff larger than `runner.diff_escalation_lines`, default 1000) and pause into guided mode with `risk_escalated_to_guided:<reason>`.
- **Controlled plan evolution & drift (`src/run/plan-evolution.js`, `src/commands/status.js`)**: split/add/deps/scope/skip mutations re-validate AC coverage and the Impact envelope, emit `plan.evolved` ledger events, and expose advisory `dag.planDrift` from `asdlc status <ID> --json`.
- **Runner metrics (`src/run/metrics.js`)**: `asdlc status --metrics` (and `--json`) now includes max observed concurrency, overlap ratio vs serial baseline, resume success rate, max review-fix rounds, and BLOCKED reasons, computed locally from `.sdd/` ledgers.
- **Deep harness probe (`src/commands/doctor.js`, `src/run/harness.js`)**: `asdlc doctor --probe-harness [name] [--json]` verifies binary/version, deterministic JSON round-trip with session-ID parsing, and clean timeout handling without switching harnesses.
- **Multi-change E2E coverage (`test/multi-change-e2e.test.js`)**: two Changes running concurrently in separate processes through shared worker/test slots, with no main-checkout or integration-branch interference.

### Fixed
- **DAG schema validation (`src/run/tasks-schema.js`)**: omitted `timeoutMs` / `maxIterations` on generated tasks are now treated as unset instead of invalid.

## [1.16.3] - 2026-12-06

### Fixed
- **Direct `[TODO SYNC REQUIRED]` Prompt in `asdlc apply` (`src/commands/apply.js`)**: `asdlc apply` now emits a direct `[TODO SYNC REQUIRED]` instruction in stdout whenever `tasks.md` has tasks, ensuring OpenCode (`todowrite`), Claude Code (`TodoWrite`), Codex (`update_plan`), and Antigravity (`update_steps`) immediately sync `.tasks` even if the repo has no `.opencode/` directory or hasn't re-read `SKILL.md`.

## [1.16.2] - 2026-12-06

### Fixed
- **Multi-Host Todo/Plan UI Schema Mapping (`asdlc-apply/SKILL.md`, `asdlc-apply.md`)**: Added explicit schema mappings for Antigravity (`update_steps` with `done` status, 2–6 word imperative titles, 3–12 step bounds), Claude Code (`TodoWrite`), OpenCode (`todowrite`), and Codex (`update_plan`), and wired Host Todo UI sync into the `/asdlc-apply` slash command entrypoint.

## [1.16.1] - 2026-12-05

### Fixed
- **Nested `workflow.mode` Global & Policy Config Support (`src/lib/config.js`, `src/commands/config.js`)**: `resolveWorkflowMode()` and `asdlc config set` now recognize dot-notation `workflow.mode` (`{ workflow: { mode: ... } }`) in `~/.asdlc/config.yaml` and `.sdlc/policy.yaml` alongside `workflow_mode`, fixing cases where `asdlc config set workflow.mode auto` was silently ignored and fell back to `supervised`.

## [1.16.0] - 2026-12-05

### Added & Fixed
- **Structured `tasks` in `asdlc status <ID> --json` (`src/lib/tdd.js`, `src/commands/status.js`)**: Added `parseTaskItems()` and emitted additive `tasks: [{ id, text, done, verified, section }]` in `status --json` (guarded by `test/status.test.js` and `test/tdd.test.js`).
- **Host Todo UI & Converge Re-Sync (`asdlc-apply/SKILL.md`)**: Instructed agents to send the full `.tasks` list to the host's native Todo tool (`todowrite`, `TodoWrite`, `update_steps`) with explicit status mapping (`completed` / `in_progress` / `pending`), silent fallback when `.tasks` is absent, and immediate re-sync when Converge (Type A/B) appends new tasks.

## [1.15.0] - 2026-12-04

### Enhanced
- **Auto-Detected Full Repo `regression-tests` Gate (`src/commands/verify.js`)**: When source files are modified and no custom `gates.external` override is set, `asdlc verify` now auto-detects and runs the full repository regression test suite (`npm test`, `venv`/`.venv` `python -m pytest`, `go test ./...`, `cargo test`, or `openspec/config.yaml` `test.fullCommand`) so broken legacy tests cannot slip past incremental AC checks.
- **Stricter `tdd-evidence` Gate (`src/lib/tdd.js`)**: `checkTaskEvidence()` no longer accepts static `(test: <path>)` or `(ACn)` references alone as TDD completion evidence; completed tasks must include actual verification output (`verify:`, `verified:`, `evidence:`, `-> PASS`) or `[TEST]`/`[IMPL]` pairing.

## [1.14.0] - 2026-12-03

### Added & Changed
- **Multi-Language PR & Spec Authoring Control (`src/lib/i18n.js`)**: Eliminated mixed English/Chinese PR summaries by defaulting `renderPRComment()` to English (`en`) and supporting 5-tier language resolution (`--lang` > `ASDLC_LANG` > `.sdlc/policy.yaml` `language` anchored on `baseRef` > `asdlc config set language` > `en` default) while preserving invariant machine anchors (`Auto-Merge DENIED`, `L0–L3`, `workflow_mode`, `implementation_review`).
- **CLI & Agent Language Alignment (`src/commands/pr.js`, `src/commands/new.js`, `src/commands/config.js`)**: Added `--lang <lang>` to `asdlc new` and `asdlc pr`, validated `language` / `ui.language` in `asdlc config set`, and emitted `[LANGUAGE: <lang>]` authoring guidance in `asdlc new`.

## [1.13.3] - 2026-12-02

### Fixed
- **Zero-CI-Dependency L2/L3 & PR Guardrails (`src/lib/agents.js`, `src/commands/new.js`)**: Explicitly prohibited bypassing `asdlc pr` with raw `gh pr create` / `glab mr create` or bundling L2/L3 spec and implementation into a Single PR in the `AGENTS.md` routing block, and added explicit `[SPEC-ONLY PHASE]` guidance in `asdlc new` when `workflowMode !== 'single-pr'`.

## [1.13.2] - 2026-12-02

### Fixed
- **Working-Tree Risk Detection in `asdlc verify` (`src/commands/verify.js`)**: Local `runVerify()` now merges uncommitted/untracked working-tree changes (`git status --porcelain -uall`) with `base...head` when `head === 'HEAD'` and `!isCI`, ensuring infrastructure and production edits (e.g., `docker-compose.yml`) trigger `HARD_SUPPLY_CHAIN` (`L2`) escalation before commit.
- **Pre-Code & `impl` Heuristic L0 Guard (`src/assess/ai_judge.js`, `src/assess/rules/builtin.js`)**: Expanded `CODE_MUTATION_OR_ARCH_PATTERN` to prevent migration/architecture/infra requirements mentioning tests from being downgraded to `L0 test_only`, prevented `stage === 'impl'` with empty substantive files from inferring `L0` from text alone, and added `compose.yml`, `pyproject.toml`, `requirements*.txt`, `poetry.lock`, and `uv.lock` to `HARD_SUPPLY_CHAIN`.
- **Archive `gh` Timeout & GA Readiness Polish**: Increased `gh pr list` timeout in `asdlc archive` to 10s, aligned `README.md` (`13 core gates / 19 atomic checks`), documented the `1.x` SemVer compatibility contract, and synced `.agents/workflows/`.

## [1.13.1] - 2026-12-01

### Fixed
- **PR Review Round Telemetry Sync (`asdlc archive`)**: `asdlc archive` now performs a fail-open lookup of associated PRs (`gh pr list`, 10s timeout) to persist `reviewRounds` and `escalated` into `.openspec.yaml`, and `computeTeamMetrics()` aggregates `.openspec.yaml` `reviewRounds`, `<!-- asdlc:review-round:N -->` anchors, and `(ref: #PRRT_...)` trailers for accurate `Autonomous PR Convergence` reporting.
- **Missing Lead Time Display (`N/A`)**: `calculatePercentile()` returns `null` on empty sample arrays so `asdlc status --metrics` and `--report` render `N/A` instead of misleading `0m / 0m`.

## [1.13.0] - 2026-11-30

### Added & Changed
- **Platform-Agnostic ForgeAdapter & GitHubAdapter (#56 / #53)**: Extracted `src/lib/forge/index.js` and `GitHubAdapter` (`src/lib/forge/github.js`) with fail-closed GraphQL/REST error handling (`PR_FETCH_FAILED`, `FORGE_MUTATION_FAILED`), `comments(last: 20)` latest-reply lookup, 100-thread cap warnings, and shared `ForgeAdapter` contract tests (`test/forge.test.js`).
- **Triage & CI Hardening (#57 / #51)**: Wired `GitHubAdapter` into `asdlc apply --from-pr` and `asdlc new --from-pr` with strict fail-closed fetch/mutation semantics, `${targetBranch}..HEAD` commit range with `-n 20` fallback warning, and `pull_request_review` + `--approved` wiring in `assets/templates/asdlc-ai-review.yml`.
- **Async Spec Grill Loop & Draft Spec PRs (#58 / #52)**: Added `asdlc pr --draft` and `asdlc new --from-pr` async grill loop with distinct exit codes (`1` fetch failure vs `2` awaiting human reply), non-mutating read-only polling, and `asdlc pr` auto-ready promotion on spec lint pass.
- **GitLabAdapter & Multi-Forge Parity (#59 / #54)**: Implemented `GitLabAdapter` (`src/lib/forge/gitlab.js`) with MR discussions mapping, nested group remote parsing (`src/lib/remote.js`), GitLab `--draft` MR support (`src/commands/pr.js`), and shared `ForgeAdapter` + triage parity contract tests.
- **Day-1 Baseline Metrics & Audit Report Export (#60 / #55)**: Added Day-1 repository baseline metrics (with non-performance-evaluation disclaimer) to `asdlc status --metrics` and `--report <path>` audit export with human approval provenance (`--approved` vs platform query) in `asdlc verify`.

## [1.12.0] - 2026-11-26

### Added & Changed
- **Spec-to-Tasks Auto-Compiler (WP1)**: Extracted shared `parseSpecAcceptanceCriteria` into `src/lib/tasks-gen.js` and added `generateTasksFromSpecs()` (`asdlc lint --gen-tasks` and fallback in `asdlc apply`), compiling `[TEST]`/`[IMPL]` TDD pairs and UI foundation tasks from spec ACs while preserving existing non-empty `tasks.md` files.
- **CLI PR Triage & Circuit Breaker Execution (WP2)**: Wired `checkAntiThrashingCircuitBreaker()` (`exitCode = 2` on `round > 3` with synthesis report & `asdlc:needs-human-arbitration`), structured thread output, `--json`, and `--resolve-thread` / `--dispute` GraphQL execution into `asdlc apply --from-pr`.
- **Formal GitHub PR Review Payload & CI Reference Template (WP3)**: Added `gh api .../reviews --input -` inline-comment JSON payload to `asdlc-impl-review` and added `assets/templates/asdlc-ai-review.yml` reference workflow.
- **Skill & Command Drift Detection (WP4)**: Enhanced `checkToolHealth()` in `src/lib/tools.js` to detect missing commands, missing/stale `SKILL.md` (CRLF-normalized), and deprecated skills for `asdlc doctor` / `asdlc doctor --fix`.
- **Skills & Slash Commands Protocol Alignment**: Added `Workflow B (--from-pr)` to `asdlc-apply`, embedded `<!-- asdlc:review-round:<round> -->` anchors in review templates, aligned `--agent` flags, added `asdlc-spec-review.md` & `asdlc-impl-review.md` slash commands, and documented `asdlc status --metrics` and `anti-test-weakening`.

## [1.11.1] - 2026-11-24

### Added & Changed
- **Hard-Block Agent-Dependent Commands in Bare Terminal (`AGENT_RUNTIME_REQUIRED`)**: `asdlc new` and `asdlc apply` now detect bare interactive human terminal invocations (`isAgentRuntime()` / `requireAgentRuntime()`) and fail fast with exit code `1` and actionable slash-command hints (`/asdlc-new`, `/asdlc-apply`) unless explicit standalone flags (`--scaffold-only`, `--guard-only`, `--agent`) or an AI Agent/CI/piped runtime are active.
- **Agent-Only Subcommand Interception**: Intercepts `spec-review`, `impl-review`, `pr-review`, `review`, `grill`, `grill-me`, `batch-grill-me`, `intake`, and `run` via Commander's `command:*` listener with clear Agent guidance while keeping `buildCli().commands` minimal.
- **CLI vs. Agent Help Clarity**: Tagged the `asdlc --help` flow summary with `[CLI]` vs `[Agent]` markers.

## [1.11.0] - 2026-11-21

### Added
- **Harness Observability & Gate Friction Telemetry (`asdlc status --metrics`)**: Local friction tracking in `.sdlc/events.jsonl` (with automatic `.sdlc/.gitignore` maintenance, 5MB log rotation, and smart staging exclusion).
- **Git-Native Team Metrics Dashboard**: Aggregates 30-day velocity, P50/P90 stage lead times, risk level distribution, and autonomous PR review round convergence directly from Git history and `openspec/changes/archive/`.
- **CI Native Step Summaries**: Direct integration with `$GITHUB_STEP_SUMMARY` in `verify` and `lint` stages with detailed gate evaluation tables, iteration indicators, and addressed review thread references.
- **Player ≠ Referee Review Governance Guard**: `buildThreadResolutionPlan()` blocks author agents from auto-resolving review comments when disputing requested changes, tagging with `asdlc:needs-human-arbitration`.
- **Resilient Review Round Calculation**: `computeReviewRound()` counts formal hidden anchors (`<!-- asdlc:review-round:N -->`) or commit trailer batches `(ref: #PRRT_...)`.

## [1.10.0] - 2026-11-21

### Added
- **Anti-Test-Weakening Gate (`anti-test-weakening`)**: `asdlc verify` now detects and blocks diffs that delete test files or introduce new skip/disable annotations (`.skip(`, `xit`/`xdescribe`, `@pytest.mark.skip`, `@Disabled`, `#[ignore]`) across Java, Python, Go, Rust, and JS/TS.
- **Unresolved Clarifications Gate (`clarifications`)**: `asdlc lint` now fails if `clarifications.md` contains unresolved `[OPEN]` markers or non-empty questions under `## Open questions`.
- **Multi-Source Intake (`--from-file` / `--from-issue` & `asdlc-intake` Skill)**: `asdlc new` supports repeatable `--from-file` (`--file`) and `--from-issue` (`--ticket` / `--issue`) flags to snapshot local design documents and external GitHub/Jira/Confluence tickets into `openspec/changes/<id>/intake/` with `<untrusted-external-ticket>` prompt-injection fencing.
- **Automatic Stack Discovery in `asdlc init`**: `asdlc init` now automatically discovers the repository language stack (Java Maven/Gradle, Python, Go, Rust, Node.js) and configures `test.runner` in `openspec/config.yaml` and `AGENTS.md` out of the box (no extra flag needed; `--no-onboard` to skip, `--headless` for non-interactive greenfield bootstrap).
- **PR Review Comment Triage (`asdlc apply <id> --from-pr #<N>`)**: Fetches inline GitHub PR review threads and comments, classifying feedback into actionable items, suggestion blocks, and informational questions (with a 3-round anti-thrashing circuit breaker helper in `src/lib/triage.js`).
- **Structured Review Verdict & `reviewedSha` Binding**: `asdlc lint` and `asdlc verify` now support YAML front-matter (`asdlc.review/1`) in `review.md` and validate `reviewedSha` against `HEAD` to prevent stale review reuse.

### Changed & Fixed
- **Truthful Merge Approval Provenance**: `asdlc approve` now records actual Git merge commit SHA and approver identity (`provenance: git-merge-sha`) instead of generating synthetic 6-dimension PASS scores when no prior `review.md` exists.
- **Binary & Large File Semantics Immunity**: `batchAnalyzeFileSemantics` automatically skips binary/media extensions and files larger than 2MB, preventing stalls on archives or model weights.
- **Acceptance Test Failure Diagnostics**: `asdlc verify` captures and displays the trailing failure summary when `acceptance-tests` fail.

## [1.9.2] - 2026-11-13

### Changed & Fixed
- **Review Skills Auto-Post in PR Mode**:
  - `asdlc-spec-review` and `asdlc-impl-review` skills now automatically post review comments to GitHub PRs directly without halting for interactive confirmation when invoked with a PR URL or number.
  - In local mode (invoked with a local `changeId`), reviews continue to print cleanly to the terminal/stdout.
- **CLI DX & Default Branch Unification**:
  - `asdlc pr <changeId> [targetBranch]`: Made `[targetBranch]` optional, automatically resolving from `.openspec.yaml` target branch or repository default branch via `resolveDefaultBranch()`.
  - Migrated `asdlc pr` topology detection to centralized `resolveTopology()` helper.
  - Unified default branch resolution across `asdlc verify` and `asdlc pr`.
- **Skills & Documentation Alignment**:
  - Synchronized `asdlc-lint` and `asdlc-pr` skills across `.agents/skills/` and `assets/skills/` for the Two-Track lifecycle.
  - Removed superseded temporary design docs (`docs/risk-detection-hardening.md` and `docs/single-pr-approval-decoupling.md`) in favor of canonical root and reference docs.
  - Added repository-wide `.gitattributes` (`* text=auto eol=lf`) to enforce LF line endings across Windows and Unix platforms.

## [1.9.1] - 2026-11-12

### Added
- **Unified Topology Resolver (`lib/level.js#resolveTopology`)**: Consolidates effective governance level (including tamper detection), workflow mode precedence, and Single-PR eligibility into a single helper consumed by `approve` and `status`.
- **Shared Default Branch Resolution (`lib/git.js#resolveDefaultBranch`)**: Shared across `apply`, `approve`, `status`, and `resolveTopology` so repositories using `master` or lacking `origin/main` still anchor policy floors and risk history accurately.
- **`asdlc approve --mode` / `--protected-branch` / `--target-branch`**: Consistent CLI options for mode overrides and target branch resolution.
- **Two-Track Agent Routing & Skills**: Updated `AGENTS.md` routing template and `asdlc-approve` / `asdlc-apply` / `asdlc-new` skills to distinguish **Track A (Dual-PR)** and **Track B (Single-PR)**.

### Changed & Fixed
- **Single-PR `approve` Idempotency & Guard Hardening (P0)**:
  - Explicit `asdlc approve <ID>` on Single-PR (`L0`/`L1`) changes idempotently transitions pre-implementation status (`draft`/`spec_review`/unset) to `ready_for_impl` without creating `specSha`, git tags, commits, or modifying `review.md` (preserving `human-gate` enforcement). Post-implementation states (`archived`, etc.) are preserved without regression.
  - Tampered changes (`topology.tampered`) now fail fast with `LEVEL_TAMPERED`.
  - Track A (`L2`/`L3`/`spec-first`/unlevelled) explicit `approve <ID>` now verifies Spec PR merge evidence on the target branch and fails fast with `SPEC_NOT_MERGED` if unmerged.
  - Post-merge hook path (no `changeId`) remains 100% unchanged.
- **Truth in `asdlc status`**:
  - Stage 3 in Single-PR mode now renders as `[~] 3 spec approval (co-located in single PR; human sign-off at merge)` instead of `[x] 3 spec approved on origin/main`.
  - `asdlc status --json` adds non-breaking `mode: "single-pr"` and `approvalTrack: "colocated"` fields in Single-PR mode.
  - `status` now displays the effective governance level (e.g., showing `L2` if escalated/tampered) and displays `unlevelled` (Dual-PR) rather than `L1` when no level is declared.
- **`asdlc apply` DX**: Only prints `marked status=ready_for_impl` on actual state transition, avoiding duplicate logs on idempotent re-runs.

### Upgrade Notes
- Existing repositories should run `asdlc doctor --fix` after upgrading to refresh `AGENTS.md` and local skill templates with the Two-Track lifecycle guidance.

