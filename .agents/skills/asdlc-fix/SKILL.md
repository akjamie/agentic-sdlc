---
name: asdlc-fix
description: "Address review comments on any open Spec or Implementation PR: auto-detect PR type and change ID, triage findings, fix, verify, push, and resolve threads."
---

# /asdlc:fix - Unified PR Review Feedback Fixer

Use this skill when the user asks to address review comments on a PR (for example `"fix comments on PR #57"` or `/asdlc-fix 57`).

---

## Command

```powershell
asdlc fix <PR> --agent
```

- `<PR>` accepts a number (`57`), `#57`, or a PR URL.
- `--change <ID>` overrides change-ID auto-resolution (from `.openspec.yaml` `prUrl`, PR head branch, or PR title).
- `--type spec|impl` overrides PR-type auto-detection (from labels, title, branch, or change state).
- `--dry-run` / `--no-fix` / `--json` keep the run read-only and print triage findings or structured JSON.
- `--resolve-thread <threadId>` with `--commit`, `--reply`, `--dispute` resolves an Implementation PR thread after fixes are committed.

---

## Routing

`asdlc fix` fetches PR metadata first and fails closed on merged or closed PRs:

- **Merged Spec PR** -> tells you to sync the target branch and run `asdlc approve <ID>`.
- **Merged Implementation PR** -> tells you to sync the target branch and run `asdlc archive <ID>`.
- **Closed unmerged PR** -> refuses; reopen the PR or start a new change.

### Spec PR

1. In an agent session `asdlc fix <PR> --agent` is read-only triage: it prints actionable spec findings.
2. Amend only `openspec/changes/<ID>/` (`proposal.md`, `specs/**`, `design.md`, `tasks.md`, `clarifications.md`).
3. Run `asdlc lint <ID>` until it passes.
4. Commit and push the spec branch. In a standalone terminal the planning harness performs these steps automatically.

### Implementation PR

1. Triage unresolved threads into `SUGGESTION_BLOCK`, `ACTION_REQUIRED`, `INFORMATIONAL_QUESTION`, `NON_ACTIONABLE`.
2. `SUGGESTION_BLOCK`: apply the exact suggestion, run tests, commit with `fix(review): <summary> (ref: #<threadId>)`.
3. `ACTION_REQUIRED`: TDD fix, run `asdlc verify <ID>`, commit with `(ref: #<threadId>)`, push, reply with the commit SHA, then resolve.
4. `INFORMATIONAL_QUESTION`: reply with a grounded answer; do not mutate code or resolve.
5. `SPEC_CONFLICT` / disputed threads: never edit locked specs or self-resolve; reply citing the approved spec and attach `asdlc:needs-human-arbitration`.
6. In `goal` mode a standalone terminal can run the fix/verify/push loop automatically; agent and JSON contexts stay triage-only unless `--fix` is passed.

---

## Compatibility

Legacy commands remain supported and route to the same engines:

- `asdlc new <ID> --from-pr <PR>` — Spec PR review fixes.
- `asdlc apply <ID> --from-pr <PR>` — Implementation PR review fixes.
