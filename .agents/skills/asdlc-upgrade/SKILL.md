---
name: asdlc-upgrade
description: "Upgrade the Agentic SDLC toolchain: asdlc CLI, OpenSpec engine, Graphify knowledge graph, managed schemas, and post-upgrade health check."
---

# /asdlc:upgrade - Self-Maintenance & Toolchain Upgrader

This skill upgrades all components of the Agentic SDLC toolchain.

---

## Command

```powershell
asdlc upgrade
```

### Options

- `--no-asdlc`: Skip upgrading the `asdlc` CLI.
- `--no-openspec`: Skip upgrading OpenSpec.
- `--no-graphify`: Skip upgrading Graphify.
- `--no-schema`: Skip refreshing the BU-managed schema.
- `--no-doctor`: Skip the post-upgrade health check.
- `--target <branch>`: Target integration branch for the isolated harness update PR.
- `--no-pr`: Commit harness updates on an isolated branch without pushing or opening a PR.
- `-y, --yes`: Skip interactive target branch confirmation.

---

## Governance Rule: Never Mix Harness Updates into Spec/Impl PRs

> [!IMPORTANT]
> **IDE agents MUST NOT** manually copy or commit `.agents/`, `.github/skills/`, `.github/prompts/`, `AGENTS.md` routing blocks, or `.asdlc/harness.lock` into an active `spec/*` or `feat/*` branch.
> Always run `asdlc update` (which uses an isolated git worktree rooted at the target integration branch and opens a dedicated `chore/asdlc-update-v<ver>` PR labeled `asdlc:harness-update`).

```powershell
# Refresh local graphify KB + open an isolated harness update PR
asdlc update

# Explicit target branch (e.g. GitFlow develop or v2)
asdlc update --target develop

# Commit on isolated branch only (no push / PR)
asdlc update --no-pr
```

Target branch precedence: `--target` > `openspec/config.yaml` (`targetBranch`/`defaultBranch`) > `.asdlc/harness.lock` (`targetBranch`) > `origin/HEAD` (or `main`/`master`). If unresolved in non-TTY mode, `asdlc update` fails closed and never falls back to a `spec/*` or `feat/*` branch.

---

## What It Does

1. **CLI Upgrade**: Updates `@akjamie/agentic-sdlc` to the latest release via `npm install -g @akjamie/agentic-sdlc@latest`.
2. **OpenSpec Upgrade**: Keeps OpenSpec CLI up-to-date (`npm install -g openspec@latest`).
3. **Graphify Upgrade**: Updates the AST knowledge graph tool (`uv tool install --upgrade graphifyy` or `pip install --upgrade graphifyy`).
4. **Schema Refresh**: Refreshes centrally managed schemas and templates.
5. **Doctor Check**: Runs an automatic post-upgrade diagnostic report.
