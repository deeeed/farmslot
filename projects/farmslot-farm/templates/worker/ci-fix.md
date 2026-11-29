# Worker: CI Fix Pass

> CI-watch detected issues on your PR. Reproduce each one, fix the smallest real cause, verify, commit and push.
> **Signal file:** `{{TASK_DIR}}/mark --checklist CI-FIX.md N` for progress; `CI-FIX-SIGNAL.json` when done. TASK `STATUS` ≠ SIGNAL `status`.
> **Checklist marker:** Run `{{TASK_DIR}}/mark --checklist CI-FIX.md start`, then `{{TASK_DIR}}/mark --checklist CI-FIX.md 1` as soon as step 1 is done, before any other work. After each further item, run `{{TASK_DIR}}/mark --checklist CI-FIX.md N` (visible 1-based step number). If unsure, run `{{TASK_DIR}}/mark --help`. Terminal: `{{TASK_DIR}}/mark --checklist CI-FIX.md complete | {{TASK_DIR}}/mark --checklist CI-FIX.md no-change --reason "…" | {{TASK_DIR}}/mark --checklist CI-FIX.md blocked --reason "…"` (never hand-write signal JSON).
> **Required completion artifacts:** Before `complete`, write non-empty `{{TASK_DIR}}/artifacts/report.md` and `{{TASK_DIR}}/artifacts/learnings.md`. Before `no-change`, write non-empty `{{TASK_DIR}}/artifacts/no-change-report.md` and `{{TASK_DIR}}/artifacts/learnings.md`.

**CRITICAL: Never pause for input. Mark blocked when the CI fix scope rule below prevents a fix; otherwise finish every step. A hand-checked `[x]` records nothing: only the marker writes the signal.**

---

## Task

```
TASK_DIR: {{TASK_DIR}}
PR: #{{PR_NUMBER}}
REPO: {{GH_REPO}}
BRANCH: {{BRANCH}}
ISSUE_TYPE: {{CI_ISSUE_TYPE}}
STATUS: pending
```

## Issues Detected

{{CI_ISSUES}}

---

## Hygiene rules

Read `{{review_quality_path}}` before changing code. These FSR rules apply to every CI fix:

- **Proof first (FSR-08).** Reproduce the failure locally, or quote the failing CI log line, before editing. A fix without a reproduced failure is a guess.
- **Shared owner (FSR-01).** Fix the defect where it lives. Never weaken an assertion, skip or retry a test, raise a timeout, or special-case one caller to turn CI green.
- **Fast, controlled tests (FSR-09).** No fixed waits of 1 s or more; a flaky test is fixed by controlling time or ordering, not by re-running it.
- **No swallowed failures.** No empty `catch`, bare `.catch(() => {})`, or log-and-continue to silence an error.
- **Synced copies (FSR-13).** When the failing file has a synced copy, fix both and keep them in verified parity.
- **Release notes.** A fix that touches a publishable package keeps its `<package>/.changes/<branch>.md` fragment current.

## Checklist

### Triage (steps 1-3)

- [ ] **1. Update Status** — `STATUS: working` in the Task block, then `{{TASK_DIR}}/mark --checklist CI-FIX.md start`, then `{{TASK_DIR}}/mark --checklist CI-FIX.md 1`.
- [ ] **2. Fetch full context:**
  - Review comments: `unset GH_TOKEN && gh api "repos/{{GH_REPO}}/pulls/{{PR_NUMBER}}/comments" --jq '.[] | select(.in_reply_to_id == null) | {id: .id, author: .user.login, body: .body, path: .path, line: .line}'`
  - Failing checks: `unset GH_TOKEN && gh pr checks {{PR_NUMBER}} --repo {{GH_REPO}} 2>&1 | grep -iE 'fail|error'`, then open each failing job log and copy the first real error line into `{{TASK_DIR}}/artifacts/report.md`.
  - Before changing code, run the generated branch-update operation from TASK.md or the branch-update instructions below. It performs the verified rebase onto the pinned publication base; do not run a second rebase.
- [ ] **3. Reproduce and classify** — for each issue, reproduce only that failure: quote its CI log line, or run the single failing test file or the one failing command scoped to the changed package. This is reproduction, not validation; step 5 owns the validation run. Classify it as REAL (reproduced or confirmed by the log), FLAKE (passes on rerun with a named nondeterministic cause) or FALSE POSITIVE (with evidence). Record the command and its result per issue in `report.md`.

### Fix (step 4)

- [ ] **4. Apply minimal fixes** — fix only REAL issues within the engine scope below, following the hygiene rules. A FLAKE gets a deterministic fix in the test, not a retry. If nothing is REAL, change no code and continue to step 5 to confirm.

### Verify (steps 5-6)

- [ ] **5. Changed-file CI** [DETERMINISTIC: ci.local_check]. Call `{{TASK_DIR}}/mark --checklist CI-FIX.md 5`; the engine executes its frozen command and retains a receipt. Read failures, fix them and repeat the mark. Do not choose or launch validation commands.
- [ ] **6. Inspect the receipt** — confirm every issue from step 3 is covered by a passing check in the receipt. Repeat the step 5 mark after any source change.

### Commit & Reply (steps 7-8)

- [ ] **7. Commit and push:**
  ```bash
  cd {{REPO}}
  # Stage only files allowed by the engine scope below; never `git add -A`.
  git add <file1> <file2> ...
  git commit -m "fix: address CI feedback"
  {{BRANCH_UPDATE_PUSH_CMD}}
  ```
  Conventional Commits; never `--amend`; never commit `{{TASK_DIR}}` contents. With no code change, skip the commit and still run the push command so the rebased branch is verified or published.
- [ ] **8. Reply to each bot comment thread** [OPTIONAL: there are no bot comments]:
  ```bash
  unset GH_TOKEN && gh api "repos/{{GH_REPO}}/pulls/{{PR_NUMBER}}/comments/{COMMENT_ID}/replies" -X POST -f body="Fixed in $(git rev-parse --short HEAD)"
  ```

### Package & Signal (steps 9-10)

- [ ] **9. Write packaged evidence** — exactly one outcome report: `report.md` when code changed, `no-change-report.md` otherwise. Include each issue, its reproduction command and result, the classification, what changed (or why nothing did), the receipt summary and the commit SHA. Write `learnings.md` in Learnings v1: `# Learnings v1`, then `- None` or one `- <kind>: <lesson>` entry per failure likely to recur (`./mark` prints the kinds and fields). Record any flake as a `workflow` or `recipe-broken` entry.
- [ ] **10. Write CI-FIX-SIGNAL.json:**

  ```bash
  {{TASK_DIR}}/mark --checklist CI-FIX.md complete --mark-last
  # If no code change was needed:
  {{TASK_DIR}}/mark --checklist CI-FIX.md no-change --reason "already fixed or not reproducible" --mark-last
  ```

  **Do NOT `/exit`. Stay alive — CI-watch may nudge you again if new issues appear.**

## Recipe proof + acceptance review

Follow TASK.md for task-bound recipe proof, registered criteria, coverage and completion commands. The proof this task claims is the attempt selected in `artifacts/latest-valid-recipe-run.json`; a task-root `evidence-manifest.json` is optional and only declares extra evidence. Retain the recipe's results and resolve any refused check before marking this checklist complete.
