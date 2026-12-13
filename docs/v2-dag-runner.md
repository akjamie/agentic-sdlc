# V2 Local DAG Runner Guide (`v2.0.0-alpha.2`)

This guide covers the **M0–M3** capabilities of the V2 Local DAG Runner on the `v2` branch. All existing V1 workflows remain fully backward-compatible when `tasks.yaml` is not present.

---

## 1. Configure `runner.mode`, Harness & Models

### Execution Pace (`runner.mode`)
`runner.mode` controls execution pace (`guided` vs `goal`) independently of `workflow_mode` (`supervised` | `spec-first` | `auto`):

- **`guided`** *(default)*: Enforced for `L2`/`L3`, low confidence, and `mandatory_human_review`; `runner.mode` is recorded in the ledger and validated against the risk matrix (checkpoint pause hooks are scheduled for M4).
- **`goal`**: Allowed **only** on `L0`/`L1` changes with non-low confidence and no `mandatory_human_review`.

Set globally in `~/.asdlc/config.yaml`:

```bash
asdlc config set runner.mode guided   # or: goal
asdlc config get runner.mode
```

Precedence order:
`--runner-mode` (CLI override) > `ASDLC_RUNNER_MODE` (Env) > `.sdlc/policy.yaml` (`runner.mode`) > `~/.asdlc/config.yaml` (`runner.mode`) > `guided`.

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
