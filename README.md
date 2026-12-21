# agentic-sdlc

[![npm version](https://img.shields.io/npm/v/@akjamie/agentic-sdlc?color=6366f1&label=npm)](https://www.npmjs.com/package/@akjamie/agentic-sdlc)
[![version](https://img.shields.io/badge/version-v2.1.0-6366f1.svg)](package.json)
[![license](https://img.shields.io/badge/license-Apache--2.0-10b981.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20.19.0-38bdf8.svg)](https://nodejs.org/)
[![tests](https://img.shields.io/badge/tests-362-10b981.svg)](#development)

**A risk-aware delivery system for AI coding agents.** Turn an idea into a reviewed, verifiable change with explicit scope, executable work, and human approval where risk demands it.

`agentic-sdlc` (`asdlc`) works with AI coding environments and keeps governance in your Git repository. It combines spec-driven development, risk-tiered review, and an optional local DAG runner. Use the paced `guided` mode or let eligible low-risk work run end to end with `goal` mode.

> AI can produce code faster than teams can safely review it. `asdlc` makes the intent, boundaries, evidence, and approval path visible before that speed becomes delivery risk.

## Why teams use it

AI-assisted delivery creates three persistent engineering problems:

1. **Review bandwidth is limited.** Code generation scales quickly; careful architectural review does not. Frequent, broad changes make it harder to focus human attention on consequential decisions.
2. **The author can become the referee.** When one agent implements a change and writes its tests from the same interpretation, passing tests may confirm the agent's assumptions instead of the intended behavior.
3. **Prompts leave boundaries implicit.** A local request can lead an agent into shared modules, public APIs, configuration, or data contracts, causing regressions beyond the intended change.

`AGENTS.md` and prompts help communicate expectations, but they are guidance. `asdlc` adds repository-level contracts and deterministic checks: define the change, declare its impact, validate the plan, record evidence, and route approval according to risk.

## What makes `asdlc` different

- **Risk determines the delivery path.** Changes are assessed from `L0` to `L3`. Routine, bounded work can use a single PR; high-impact API, schema, security, or architecture work follows a spec-first path with a separate approval point.
- **Plan before implementation.** `asdlc new` helps an agent explore the repository, ask focused clarification questions, and author a spec and tasks. DAG plans can declare dependencies, acceptance criteria, and file scope.
- **Choose the execution pace.** `guided` pauses at task-wave checkpoints and before independent review. `goal` runs eligible low-risk DAG work through implementation, review, verification, and PR creation; risk escalation hands control back for a human decision.
- **Keep implementation and review independent.** A separate review session checks the result, while `asdlc verify` runs deterministic gates for scope, tests, spec integrity, and approval requirements.
- **Keep the workflow in Git.** Specs, policy, task plans, review evidence, and runner events live alongside the code. Worktree isolation and a hash-chained event ledger support safe execution and recovery.
- **Use your existing AI tools.** `asdlc init` installs matching skills and slash commands for detected IDE agents. The CLI and IDE skills share the same governance and workflow instead of creating separate processes.

## Two decisions, two settings

The project has two independent workflow controls:

| Setting | Controls | Values |
| --- | --- | --- |
| `workflow_mode` | Risk governance, PR topology, and merge authority | `supervised` (default), `spec-first`, `auto` |
| `runner.mode` | How the local DAG runner executes eligible work | `guided` (default), `goal` |

For example, `supervised` keeps human approval at merge while allowing bounded `L0`/`L1` changes to use one PR. `spec-first` requires a separate spec approval. `auto` permits configured automation for eligible low-risk work. `goal` changes execution pace; it does not weaken risk policy or bypass human gates. `L2`/`L3`, low-confidence, or mandatory-human-review work cannot proceed unattended in goal mode.

## Get started

Requirements: Node.js `>=20.19.0`, Git, and a supported AI coding agent.

```bash
npm install -g @akjamie/agentic-sdlc
cd your-repository
asdlc init
```

Then, in your configured AI coding agent, start a change:

```text
/asdlc-new "Add idempotency keys to payment creation"
```

The agent explores the codebase, settles open decisions with you, and prepares the change artifacts. Check the generated change with `asdlc status <ID>`, then follow the route selected by its risk level and policy. For low-risk work, the typical supervised path is:

```bash
asdlc apply <ID>
asdlc verify <ID>
asdlc pr <ID>
```

High-risk or `spec-first` work requires the spec PR to be approved before implementation. `asdlc status <ID>` shows the current stage and next action; `asdlc doctor` checks the local setup.

To try the DAG runner in unattended mode for eligible work:

```bash
asdlc config set runner.mode goal
asdlc apply <ID>
```

See the [DAG runner guide](docs/v2-dag-runner.md) for task plans, concurrency, recovery, harness setup, and the full `guided`/`goal` behavior.

## How the flow works

```mermaid
flowchart LR
    A[Intent and repository context] --> B[Clarify scope and author spec]
    B --> C{Risk and policy}
    C -->|L0/L1| D[Single PR path when policy allows]
    C -->|L2/L3 or spec-first| E[Spec PR and approval]
    E --> F[Implementation]
    D --> F
    F --> G[Independent review]
    G --> H[Deterministic verification]
    H --> I[PR and human approval as required]
```

The local DAG runner is optional. Existing IDE skill workflows continue to use the same `asdlc` commands and governance; `runner.mode` selects the runner's execution pace when DAG execution is used.

## Commands you'll use

| Command | Purpose |
| --- | --- |
| `asdlc init` | Configure a repository, discover the stack, and install agent skills and commands |
| `asdlc new "<intent>"` | Start a change with repository exploration, clarification, and spec authoring |
| `asdlc status [<ID>]` | See change progress, DAG state, or repository metrics |
| `asdlc lint <ID>` | Check change artifacts, acceptance criteria, impact scope, and task plan |
| `asdlc apply <ID>` | Implement through the applicable IDE or local runner workflow |
| `asdlc verify <ID>` | Check implementation gates and required review/approval evidence |
| `asdlc pr <ID>` | Create or update the appropriate spec or implementation PR |
| `asdlc fix <PR>` | Address review comments on any open PR (Spec or Impl, auto-detected) |
| `asdlc doctor` | Diagnose toolchain and repository configuration |

`asdlc fix <PR>` is the single command for PR review feedback: it auto-detects Spec vs Implementation PR and resolves the change ID from PR metadata/title/branch. In `goal` mode standalone terminals fix, verify, and push eligible comments; agent/JSON contexts stay triage-only. The legacy forms `asdlc new <ID> --from-pr <N>` (spec) and `asdlc apply <ID> --from-pr <N>` (impl) remain supported.

## Documentation

- [Getting started](docs/getting-started.md) — guided first change walkthrough
- [DAG runner](docs/v2-dag-runner.md) — `guided` and `goal`, worktrees, plans, recovery, and harnesses
- [CLI usage](docs/usage.md) — install, commands, flags, IDE integration, and lifecycle
- [Spec format](docs/spec-format.md) — acceptance criteria, BDD structure, and lint rules
- [Operating model](docs/operating-model.md) — team roles, review, escalation, and metrics
- [Architecture](docs/architecture.md) — CLI, core, and agent skill design
- [Doctor](docs/doctor.md) — diagnostics and repair behavior
- [Glossary](docs/glossary.md) — shared terminology
- [All documentation](docs/README.md)

## Development

```bash
git clone https://github.com/akjamie/agentic-sdlc.git
cd agentic-sdlc
npm install
npm test
```

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
