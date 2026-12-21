# Local DAG Runner Guide (`v2.1.0`)

This guide covers the local DAG Runner (`asdlc apply` / `asdlc go`) and standalone `asdlc new` planning flow in `@akjamie/agentic-sdlc@2.1.0`. Existing IDE skill workflows remain available; runner execution is selected through `runner.mode` or `--runner-mode` and is independent of `workflow_mode` risk governance.

---

## 1. Configure `runner.mode`, Harness & Models

### Execution Pace (`runner.mode`: `guided` vs `goal`)
`runner.mode` controls execution pace (`guided` vs `goal`) independently of `workflow_mode` (`supervised` | `spec-first` | `auto`):

| Feature | `guided` *(Default · Checkpoint Pace)* | `goal` *(Hands-Off Long-Running)* |
| :--- | :--- | :--- |
| **Eligibility** | All levels (`L0`–`L3`), low confidence, `mandatory_human_review` | `L0`/`L1` with non-low confidence and no `mandatory_human_review` |
| **Checkpoints** | Pauses after each wave and before independent AI review | Runs continuously (`DAG -> Review -> Verify -> Auto-PR`) |
| **Integration Test Failure** | Reverts merge & pauses (`integration_test_failed`) | **Recursive Self-Improve**: reverts merge, auto-requeues with failure context, and self-heals within `maxIterations` (plus 1 final-integration self-heal round) |
| **Pre-PR Verify Failure** | Fails closed immediately | Retries once, then up to 2 bounded self-heal + re-review rounds before retrying PR; quota pauses immediately and exhausted self-heal rounds fail closed |
| **PR Creation & Missing Remote** | Manual `asdlc pr` (or `--auto-pr`) | Automatic PR creation (`--no-auto-pr` to disable); auto-creates private GitHub repo via `gh` (`--org` supported) if `origin` is missing |
| **PR Comment Loop (`asdlc fix <PR>` / `--from-pr`)** | Prints triage list for IDE Agent / human | Auto-fixes `actionable` / `suggestion` / AI review comments, re-verifies, pushes & resolves threads |

### Goal-Mode Auto-Fix Contract (Bounded)

In `goal` mode, every recoverable stage self-heals within bounded budgets before stopping:

- Task Red/Green evidence and trusted tests self-heal inside the task executor; blocked tasks are requeued / handled by the goal supervisor.
- Final integration tests, independent review findings, pre-PR verify failures, and PR review comments invoke the implementation harness and re-verify/re-review before retrying.
- Auto-fix stops immediately with an explicit reason on fatal conditions: harness quota/rate limit (`harness_quota_exceeded:*`), stall/hard timeout, aborted signal, or exhausted retry/self-heal rounds. Those conditions are surfaced in the ledger/TUI and must not be bypassed.
- `guided` mode remains checkpoint-based and fails closed for human intervention; IDE skills execute one-shot gates and report failures for the agent/human to handle. Auto-fix loops are orchestration behavior of `asdlc apply` / `asdlc go`, not hidden mutations inside `asdlc test` or `asdlc verify`.

### Tech Lead / Principal Engineer Guidance

- Treat repeated `run.paused` reasons (`harness_quota_exceeded:*`, `stalled_*`, retry exhausted) as operational blockers to route around (quota/capacity/harness), not as permission to lower gates.
- A huge change should be split upstream into smaller changes/stacked PRs. `asdlc lint` emits a `task count` warning above 15 tasks; use it as an early reviewability signal.
- Do not feed a monolithic multi-10k-line diff into one review invocation; review failures on such changes are a scope/topology problem, not something to solve by raising timeouts.

Set globally in `~/.asdlc/config.yaml`:

```bash
asdlc config set runner.mode guided   # or: goal
asdlc config get runner.mode
```

Precedence order:
`--runner-mode` (CLI override) > `ASDLC_RUNNER_MODE` (Env) > `.asdlc/policy.yaml` (`runner.mode`) > `~/.asdlc/config.yaml` (`runner.mode`) > `guided`.

> **V1 vs V2 routing:** Setting `--runner-mode`, `ASDLC_RUNNER_MODE`, or `.asdlc/policy.yaml` `runner.mode` explicitly requires V2 DAG execution (failing with `TASKS_YAML_INVALID` if `proposal.md` lacks a fenced `## Impact` YAML `paths:` block). Global `~/.asdlc/config.yaml` `runner.mode` sets the default pace without breaking legacy V1 changes.

### Workspace Modes (`worktree` vs `--in-place`)
- **Isolated Worktrees (default)**: Tasks execute in `.asdlc/worktrees/<change>/<task>` and merge onto `asdlc/int/<change>/<runId>` via `git merge --no-ff`. Supports `--concurrency > 1`.
- **In-Place (`--in-place`, CLI only)**: Executes serial tasks (`concurrency=1`) directly on the integration branch in the repository root so editors and local dev servers see live file updates immediately.

### Harness & Model Resolution
- **`runner.harness`** defaults to `opencode` (`agy | claude | codex | opencode`).
- **`runner.review.harness`** (aliases: `runner.review_harness`, `runner.reviewHarness`) optionally overrides the harness for independent review; if unset, falls back to `runner.harness`.
- **`runner.model`** (or `runner.impl_model`) sets the implementation model; **`runner.review.model`** (aliases: `runner.review_model`, `runner.reviewModel`) optionally overrides the review model and falls back to `runner.model` if unset.

```bash
asdlc config set runner.harness agy
asdlc config set runner.review.harness claude   # optional: different referee harness
asdlc config set runner.model gemini-pro
asdlc config set runner.review.model claude-opus # optional: falls back to runner.model
```

---

## 2. Author `proposal.md` (`## Impact`) and `tasks.yaml`

### `proposal.md` Impact Envelope
Include a `## Impact` section with a fenced YAML `paths:` block. Broad single-segment globs (`**`, `src/**`, `test/**`) and brace expansions (`{a,b}`) are rejected by default:

```markdown
## Impact

```yaml
paths:
  - src/payments/**
  - test/payments/**
```
```

### `tasks.yaml` DAG (under `.sdd/changes/<ID>/`)
Keep `openspec/changes/<ID>/tasks.md` in its native OpenSpec format. Place the execution DAG in `.sdd/changes/<ID>/tasks.yaml`:

```yaml
version: 1
tasks:
  - id: T1
    title: Implement payment validator
    ac: [AC1]
    scope: [src/payments/validator.js, test/payments/validator.test.js]
  - id: T2
    title: Implement ledger writer
    ac: [AC2]
    scope: [src/payments/ledger.js, test/payments/ledger.test.js]
  - id: T3
    title: Wire checkout handler
    dependsOn: [T1, T2]
    ac: [AC3]
    scope: [src/payments/checkout.js, test/payments/checkout.test.js]
```

> **Note:** Do not specify `tokenBudget` in `tasks.yaml` (rejected by schema validation; token budgets belong to the harness). Native `openspec/changes/<ID>/tasks.md` keeps its OpenSpec format and has matching `- [ ]` items checked off in-place; execution state lives under `.sdd/changes/<ID>/`.

**Task design & scheduling rules:**
- One task is a vertical, independently verifiable slice (usually one Requirement/capability group, 1–5 ACs). Do **not** split Red tests and Green implementation into separate tasks — TDD red→green runs inside each task (enforced by red/green commit evidence).
- Each task should carry its own narrowed `scope` (task-specific paths/packages), not a copy of the entire Impact envelope. Narrow scopes let the scheduler run non-overlapping tasks concurrently; overlapping scopes are serialized automatically.
- Dependencies belong to real interface/data dependencies (`dependsOn`), not synthetic fan-in/fan-out heuristics. Deterministic `tasks.yaml` compilation only infers per-task scope from spec test mappings and leaves dependency edges empty unless authored.
- When `tasks.yaml` is auto-compiled at `apply` start, `tasks.md` is rendered as its read-only projection; hand-authored micro checklists with file/class names should not become a second source of truth. `asdlc lint` warns on task-count spikes (>15) and tasks that mirror the full Impact envelope.

**Task-scoped test plan (project config stays project-owned):**
- `.sdd/policy.yaml` `test.runner` remains the project-level trusted integration gate; the tool never hardcodes workspace names or project command conventions.
- For each task, the runner derives a task-scoped plan from the committed tree: it groups changed test files by nearest workspace/module manifest (`package.json`, `go.mod`, `pyproject.toml`, `Cargo.toml`, Gradle/Maven) and runs each group from its workspace directory (e.g. `npm run test:unit -- test/foo.test.ts`, `go test ./pkg/x`, `pytest tests/test_x.py`). Multi-workspace tasks produce multiple steps whose reports are aggregated.
- Projects with custom conventions can declare an explicit generic template in `.sdd/policy.yaml`:
  ```yaml
  test:
    runner: npm run test:unit --workspaces --if-present
    task_runner: "npm run test:unit --workspace {workspace} -- {files}"
  ```
  Placeholders: `{workspace}` (repo-relative workspace/module dir), `{files}` (test files relative to the workspace cwd), `{repo_files}` (repo-relative files), `{runner}` (the configured `test.runner`).
- The task plan never silently treats a project runner that only covers another workspace as a valid Red/Green result: red-phase outcomes distinguish `tests_passed` from `compile_or_env`, and an explicit workspace-scope mismatch fails with `invalid_red_report:runner_scope_mismatch` instead of the misleading `not_assertion_failure`.

---

## 3. Lint, Apply & Inspect DAG Status

1. **Validate Spec + Impact Envelope + `tasks.yaml` DAG**:
   ```bash
   asdlc lint <ID>
   ```
   When `tasks.yaml` exists, `asdlc lint` checks:
   - `## Impact` YAML syntax, broad-glob rules, parent directory existence, and spec `(test: <path>)` containment
   - Acyclic DAG, unique IDs, valid `dependsOn` references, AC coverage (no missing or fabricated ACs), and task `scope` containment within the Impact envelope
   - Emits a non-blocking `task count` warning when a change exceeds 15 tasks (reviewability signal; does not fail lint)

   **Acceptance tests in workspaces**: `asdlc test` is compact by default: one `▸ [Test]` header, one concise line per completed workspace phase (`✓ <workspace> · files · time`), then the final result; raw commands and AC mappings are shown only with `--verbose`, and `--quiet` keeps only failures plus the final summary. It groups mapped test files by their workspace package and runs them from that package directory (for example `npm test -- test/foo.test.tsx`), so workspace config (Vitest `jsdom`, setup files, build pretests) is honored. Playwright specs under `e2e/` run via `playwright test`. This also prevents root-level hoisted runners from discovering stale `.asdlc/worktrees` copies. Custom `test.runner` configuration still overrides workspace grouping.

2. **Pre-implementation Guard & Runner Options**:
   ```bash
   asdlc go <ID> --in-place                     # Goal-mode shortcut in repo root
   asdlc apply <ID> --concurrency 2 --runner-mode guided
   asdlc fix <PR>                               # Unified PR review fix (auto-detects Spec/Impl)
   asdlc go <ID> --from-pr <PR>                 # Legacy hands-off fix loop for Implementation PR comments
   ```
   `asdlc apply` / `asdlc go` validates `runner.mode` against the change's effective risk level, confidence, and `mandatory_human_review` (and preserves Single-PR topology if a change escalated `L1 -> L2` during implementation with `escalatedInImpl: true`).
  Liveness uses `runner.stall_timeout_ms` (default `300000` = 5m with no harness event/output or worktree file change) as the inactivity watchdog; `runner.task_timeout_ms` / `task.timeoutMs` (default `900000`) remains the hard cumulative ceiling even while heartbeats continue. Transient harness failures (stalled stream, WebSocket/transport timeout, connection reset) are retried with a fresh session up to `runner.transient_retries` (default `3`, i.e. initial attempt + 3 retries) before surfacing a blocked reason; the same retry policy applies to the goal supervisor and planning harness, while quota errors, aborts, deterministic failures, and hard timeouts are never retried.

   **TUI Output (Compact by Default; `--quiet` for Summary Only, `--verbose` for Full Logs):**
   ```text
     ▄▀█ █▀ █▀▄ █   █▀▀
     █▀█ ▄█ █▄▀ █▄▄ █▄▄  Agentic Engineering Engine

     guandan · L1 · mode: goal · impl: opencode (deepseek-v4.1-flash) · review: agy (gemini-4-hydrogen)
     13 tasks · 13 pending
     ────────────────────────────────────────────────────────────────
   ▸ [T4] Deck, card identity, and seeded deal (AC9, AC10, AC11)
     ✓ [T4] Deck, card identity, and seeded deal · 53.4s, 2 commit(s) [1/13]

   ▸ [Review] agy (gemini-4-hydrogen)
   ✓ All 13 task(s) completed (1.1s)
   ✓ verify passed (20/22 checks, 2 skipped) · human-gate: auto-merge DENIED
   ✓ Implementation PR automatically created: https://github.com/org/repo/pull/1
   ```
   Normal mode prints one concise line per completed task plus failures (with log paths) and a compact summary; `--verbose` restores file events, log paths, ACs, and detailed timings; `--quiet` prints only failures/pauses and the final summary. `asdlc status <ID>` similarly hides done tasks by default and supports `--verbose` to list the full DAG.

3. **Inspect DAG State & Ledger**:
   ```bash
   asdlc status <ID> --json
   ```
   When `tasks.yaml` is present, `status --json` includes a `dag` object with `run`, `planHash`, `ready`, `downstreamBlocked`, and per-task `status`, `dependsOn`, `redCommit`, `greenCommit`, and `mergeCommit` (or `dag.error: "LEDGER_TAMPERED"` if `runner-events.jsonl` fails hash-chain verification).

---

## 4. Programmatic DAG Runner (`src/run/runner.js`)

The core DAG execution engine (`runChangeDag`) can also be driven directly with a task executor:

- Acquires a single-writer Change lease (`RUN_ALREADY_ACTIVE` if another runner is active on the same change)
- Creates an isolated integration branch (`asdlc/int/<slug>/<runId>`) and per-task worktrees (`asdlc/task/<slug>/<runId>/<taskId>`) without touching your main checkout
- Runs non-overlapping ready tasks concurrently up to `concurrency`, runs trusted tests and enforces Green-no-test-edits
- Merges completed tasks via `git merge --no-ff` (preserving commit SHAs; never rebases)
- Persists SHA-256 hash-chained events in `.sdd/changes/<ID>/runner-events.jsonl` and resumes cleanly after Ctrl-C (`task.interrupted` → `task.requeued`) or crashes (`running` → `task.requeued`)

---

## 5. M4 Guided Checkpoints & Runtime Escalation

Guided mode is a **human-in-the-loop** pace, not a different execution engine.

### Wave checkpoints (`runner.checkpoint_every`, default `1`)
Each *wave* is the set of tasks launched together after the previous wave settled. In `guided` mode the runner pauses **before launching the next wave** and returns `status: "paused"` with `pausedReason: "checkpoint_wave_completed"`.

Resume with the same command; finished tasks are never re-run:

```bash
asdlc apply <ID> --runner-mode guided
# ... paused: checkpoint_wave_completed
asdlc apply <ID> --runner-mode guided
```

### Pre-review checkpoint
After the final wave completes (and the final integration test passes), guided mode pauses **once** before the independent review session runs (`pausedReason: "checkpoint_pre_review"`). The integration branch is left intact for a human look.

### Runtime risk escalation (`goal` → `guided`)
While a `goal` run is executing, the runner re-assesses mid-run risk (effective level ≥ `L2`, low confidence, `mandatory_human_review`, or a diff larger than `runner.diff_escalation_lines`, default `1000`). If it escalates, the run pauses with `pausedReason: "risk_escalated_to_guided:<reason>"` instead of continuing unattended.

A paused checkpoint is **not a failure**: `asdlc apply` exits `0` and prints the resume command. Only real gate failures (tests, scope, merge conflicts) exit non-zero.

### Run metrics
```bash
asdlc status --metrics          # team governance metrics + Runner DAG Metrics section
asdlc status <ID> --json        # per-change payload includes dag.planDrift
```
Runner metrics are computed locally from `.sdd/changes/*/runner-events.jsonl` and report max observed concurrency, the overlap ratio vs a serial baseline, resume success rate, max review-fix rounds, and a tally of BLOCKED reasons.

### Plan evolution & drift (Track B advisory)
When the DAG is revised mid-change (split / add / deps / scope / skip), the runner re-validates AC coverage and the Impact envelope, records a `plan.evolved` ledger event with the new `planHash`, and `status --json` reports `dag.planDrift` (`DIFFERS` once the plan has evolved after the baseline snapshot). Drift is **advisory only** — it never blocks `apply` or `verify`.

---

## 6. Standalone `asdlc new` (V2)

`asdlc new "<intent>"` no longer requires an agent session. Outside an agent runtime (and without `--scaffold-only`) it:

1. Scaffolds `openspec/changes/<ID>/` (explore, proposal skeleton, clarifications, governance level).
2. Probes and drives the configured **planning harness** (`runner.harness`, or `--harness` / `--model`) to author `proposal.md`, `specs/**`, `clarifications.md`, and `tasks.md`.
3. Runs a bounded clarification loop: open `- [OPEN] ...` items in `clarifications.md` are asked back to the author (up to `--plan-rounds`, default `3`), and answers are recorded as settled decisions before re-invoking the harness.
4. Runs `asdlc lint <ID>` (validating the `## Impact` envelope, BDD scenarios, and ACs) and reports the result. `.sdd/changes/<ID>/tasks.yaml` is **not** created during `new` — it is deterministically compiled from the approved `specs/**` ACs and `## Impact` at `asdlc apply <ID>` start when absent (and can be refined mid-run via controlled plan evolution).

```bash
asdlc new "add rate limiting to the payments API"
asdlc new "add rate limiting to the payments API" --harness claude --plan-rounds 2
asdlc new "scaffold only please" --scaffold-only
```

Notes:
- In an agent runtime (or with `--scaffold-only`) behaviour is unchanged: the change is scaffolded and the agent drives the rest.
- Non-interactive stdin without injected answers lets the harness self-settle; unresolved questions remain in `clarifications.md` and are surfaced by `asdlc lint`.
- `apply` remains the single implementation entry point.

### Deep harness probe
```bash
asdlc doctor --probe-harness              # probe the configured runner harness
asdlc doctor --probe-harness claude       # probe a specific adapter
asdlc doctor --probe-harness --json       # machine-readable stage-by-stage result
```
The probe checks the binary + `--version`, a deterministic JSON round-trip (including session-ID parsing), and clean timeout handling. Any failure is reported per stage; the probe never switches harness/model silently.

---

## 7. Multi-Change Concurrency

Two Changes can be implemented at the same time in one repository, each in its own process:

- **Change lease**: single writer per Change (`RUN_ALREADY_ACTIVE` on conflict); different Changes run in parallel.
- **Shared worker & test slots**: `.sdd/locks/` slots are shared repo-wide, so total concurrent task workers/tests stay within capacity regardless of how many Changes are running.
- **Isolated checkouts**: every run uses its own integration branch (`asdlc/int/<slug>/<runId>`) and per-task worktrees; your main checkout is never switched or dirtied, and task worktrees are cleaned up after each run.

