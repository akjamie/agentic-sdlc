---
name: asdlc-fix
description: "Address review comments on any open PR (auto-detects Spec vs Implementation PR and change ID)"
---

# /asdlc-fix - Address PR Review Comments

Fix review feedback on a Spec PR or an Implementation PR with one command. The PR type and change ID are auto-detected from PR labels/title/branch/metadata.

## Usage

```bash
asdlc fix <PR> --agent
```

- `<PR>` accepts a number (`57`), `#57`, or a PR URL.
- `--dry-run` prints findings only (no writes); `--json` returns machine-readable triage.
- `--change <ID>` is a rarely needed override for change-ID resolution.

## Behavior

1. Fetches PR state and refuses merged/closed PRs (merged Spec PR -> `asdlc approve <ID>`; merged Impl PR -> `asdlc archive <ID>`).
2. Resolves the change ID and routes:
   - **Spec PR**: read-only triage in agent sessions; amend `openspec/changes/<ID>/`, run `asdlc lint <ID>`, commit & push (standalone terminals auto-fix via the planning harness).
   - **Implementation PR**: 4-way triage (`SUGGESTION_BLOCK`, `ACTION_REQUIRED`, `INFORMATIONAL_QUESTION`, `NON_ACTIONABLE`), fix with TDD + `asdlc verify`, commit with `(ref: #<threadId>)`, push, reply/resolve; never mutate locked specs (escalate conflicts with `asdlc:needs-human-arbitration`).
3. Legacy forms remain supported with advanced controls: `asdlc new <ID> --from-pr <PR>` (spec) and `asdlc apply <ID> --from-pr <PR>` (impl, including `--resolve-thread` / `--harness` / `--model`).
