# ASDLC Troubleshooting & Recovery Cheat Sheet

Quick copy-paste commands for the most common failures in `goal` and `guided` modes.

---

## 1. `asdlc new --from-issue <N>` timed out or interrupted

**Symptom**
```text
× Harness 'opencode' timed out after 600000ms
```
Re-running `asdlc new --from-issue <N>` fails with:
```text
× Working tree has uncommitted changes:
  ?? openspec/changes/<slug>/...
```

**Resume (keeps existing `intake/`, `explore.md`, `proposal.md`)**
```powershell
asdlc new --resume <slug>
```

**Optional: resume with another harness**
```powershell
asdlc new --resume <slug> --harness agy
```

**Start over from scratch**
```powershell
Remove-Item -Recurse -Force openspec/changes/<slug>
asdlc new --from-issue <N>
```

---

## 2. `asdlc apply <slug>` paused or timed out mid-run

**Resume from the exact checkpoint (completed tasks are skipped)**
```powershell
asdlc apply <slug>
```

**Check where it stopped and which task blocked**
```powershell
asdlc status <slug>
```

**Common pause reasons**
- `timed out after 900s` / `stalled`: just re-run `asdlc apply <slug>` to retry.
- `green_modified_test_files`: agent edited a test file during the green phase. Inspect the task branch/log, keep assertions unchanged in green (or move test edits to red), then re-run `asdlc apply <slug>`.
- `harness_quota_exceeded`: wait for quota reset or switch harness/model, then re-run `asdlc apply <slug>`.

---

## 3. `Working tree has uncommitted changes` before `asdlc new`

**Check what is dirty**
```powershell
git status -s
```

**If leftover metadata from a completed/merged change**
```powershell
git checkout -- openspec/changes/<old-slug>/.openspec.yaml openspec/changes/<old-slug>/tasks.md openspec/changes/<old-slug>/risk-assessment.yaml openspec/changes/<old-slug>/risk-history.jsonl
```
*(In `asdlc` >= v2.7, non-in-place `auto-PR` cleans these automatically for files that were clean prior to the run.)*

---

## 4. `asdlc fix <PR>` failed or needs a retry

**Run directly from any branch (goal mode auto-creates an isolated worktree)**
```powershell
asdlc fix <PR>
```

**Inspect review-fix failure logs**
Look under `.sdd/changes/<slug>/runs/pr-fix-*/`:
- `independent-review.log` — reviewer output and verdict
- `review-fix-1.log` — fixer output when review returned `REQUEST_CHANGES`

**If `PR_FIX_LOCAL_AHEAD` appears (local commits ahead of remote PR head)**
```powershell
git reset --hard <remote-pr-head-sha>
asdlc fix <PR>
```

**Deferred findings (`[DEFERRED:major]` / `[DEFERRED:advisory]`)**
These touch files outside `proposal.md` `Impact.paths` (for example `.github/workflows/ci.yml`). Fix them in a separate chore PR or expand `Impact.paths` intentionally — do not force a feature PR to edit unrelated infra.

---

## 5. `review-credential is stale` in `asdlc verify <slug>`

**Symptom**
```text
× review-credential — bound review credential is stale (reviewed <old>, current <new>)
```

**Fix (read-only refresh on the integration branch)**
```powershell
asdlc review <slug>
asdlc verify <slug>
```

---

## 6. `asdlc test <slug>` / `asdlc verify <slug>` from the wrong branch

In `asdlc` >= v2.7, both commands automatically resolve and run against the recorded `integrationBranch` (`asdlc/int/<slug>/...`) in a temporary detached worktree without touching your current branch.

To inspect the integration branch manually:
```powershell
asdlc status <slug>
git log -n 5 --oneline asdlc/int/<slug>/<runId>
```

---

## 7. Quick Reference: Read vs Write Commands

| Command | Mode | Purpose |
| :--- | :--- | :--- |
| `asdlc status [ID]` | Read-only | Show stage, progress, and next command |
| `asdlc lint <ID>` | Read-only | Check spec artifacts and BDD rules |
| `asdlc test <ID>` | Read-only | Run mapped acceptance tests |
| `asdlc verify <ID>` | Read-only | Run all verification gates |
| `asdlc review <ID\|PR>` | Read-only | Run standalone independent AI review |
| `asdlc new ...` | Write | Start or `--resume` a change spec |
| `asdlc apply <ID>` | Write | Run DAG implementation + review (+ auto-PR in goal mode) |
| `asdlc fix <PR>` | Write | Address PR review comments (+ re-review/verify/push) |
| `asdlc archive <ID>` | Write | Archive merged change and sync living specs |
