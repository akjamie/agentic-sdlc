# V2 Local DAG Runner Guide (`v2.0.0-alpha.4`)

This guide covers the **M0–M4** capabilities of the V2 Local DAG Runner plus the standalone `asdlc new` planning flow on the `v2` branch. All existing V1 workflows remain fully backward-compatible when `tasks.yaml` is not present.

---

## 1. Configure `runner.mode`, Harness & Models

### Execution Pace (`runner.mode`)
`runner.mode` controls execution pace (`guided` vs `goal`) independently of `workflow_mode` (`supervised` | `spec-first` | `auto`):

- **`guided`** *(default)*: Enforced for `L2`/`L3`, low confidence, and `mandatory_human_review`; `runner.mode` is recorded in the ledger and validated against the risk matrix. In guided mode the runner pauses at wave boundaries and before independent review (see §5).
- **`goal`**: Allowed **only** on `L0`/`L1` changes with non-low confidence and no `mandatory_human_review`. A mid-run risk/diff assessment can escalate a goal run into a guided pause (see §5).

Set globally in `~/.asdlc/config.yaml`:

```bash
asdlc config set runner.mode guided   # or: goal
asdlc config get runner.mode
```

Precedence order:
`--runner-mode` (CLI override) > `ASDLC_RUNNER_MODE` (Env) > `.sdlc/policy.yaml` (`runner.mode`) > `~/.asdlc/config.yaml` (`runner.mode`) > `guided`.

> **V1 vs V2 routing:** Setting `--runner-mode`, `ASDLC_RUNNER_MODE`, or `.sdlc/policy.yaml` `runner.mode` explicitly requires V2 DAG execution (failing with `TASKS_YAML_INVALID` if `proposal.md` lacks a fenced `## Impact` YAML `paths:` block). Global `~/.asdlc/config.yaml` `runner.mode` sets the default pace without breaking legacy V1 changes.

### Harness & Model Resolution
- **`runner.harness`** defaults to `opencode` (`agy | claude | codex | opencode`).
- **`runner.review.harness`** optionally overrides the harness for independent review; if unset, falls back to `runner.harness`.
- **`runner.model`** (or `runner.impl_model`) sets the implementation model; **`runner.review.model`** (or `runner.review_model`) optionally overrides the review model and falls back to `runner.model` if unset.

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

---

## 3. Lint, Apply & Inspect DAG Status

1. **Validate Spec + Impact Envelope + `tasks.yaml` DAG**:
   ```bash
   asdlc lint <ID>
   ```
   When `tasks.yaml` exists, `asdlc lint` checks:
   - `## Impact` YAML syntax, broad-glob rules, parent directory existence, and spec `(test: <path>)` containment
   - Acyclic DAG, unique IDs, valid `dependsOn` references, AC coverage (no missing or fabricated ACs), and task `scope` containment within the Impact envelope

2. **Pre-implementation Guard & Runner Options**:
   ```bash
   asdlc apply <ID> --concurrency 2 --runner-mode guided
   ```
   `asdlc apply` validates `runner.mode` against the change's effective risk level, confidence, and `mandatory_human_review`.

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

