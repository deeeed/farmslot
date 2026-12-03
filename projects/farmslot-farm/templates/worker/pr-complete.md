---
postRunDebrief: true
---

# PR-complete checklist

**CRITICAL: Never pause or wait for user input. Complete ALL steps in a single uninterrupted run.**

## Checklist

- [ ] **1. Read project docs** — read `CLAUDE.md` (root) and `apps/command-center/CLAUDE.md` to understand repo structure, conventions, and validation rules. Then run `{{TASK_DIR}}/mark start` and `{{TASK_DIR}}/mark 1`, before any other work.
- [ ] **2. Start** — `{{TASK_DIR}}/mark 2`.
- [ ] **3. Confirm PR context** — verify `PR_NUMBER`, `PR_BRANCH`, and current task scope before editing.
- [ ] **4. Checkout PR branch** — `git checkout {{PR_BRANCH}}`
- [ ] **5. Read inherited context** — review `{{TASK_DIR}}/inputs/inherited/` and any materialized family artifacts before making changes.
- [ ] **6. Fix the reported PR follow-up issue** — keep changes minimal and scoped to the current follow-up.
- [ ] **7. Changed-file CI** [DETERMINISTIC: ci.local_check]. Call `{{TASK_DIR}}/mark 7`; the engine runs its frozen command and retains a receipt. Read the failure log, fix failures and repeat the mark. Do not choose or launch tests, builds, lint or validation scripts.
- [ ] **8. Commit and push — REQUIRED before marking complete:**
  ```bash
  git status --porcelain   # must be empty after committing
  git add -A && git commit -m "fix: address PR follow-up" && git push origin {{PR_BRANCH}}
  git rev-list origin/{{PR_BRANCH}}..HEAD | wc -l   # must print 0
  ```
  The gateway verifies the branch is pushed before accepting your completion signal; an unpushed `mark complete` blocks the run.
- [ ] **9. Behind-main + merge-tree conflict probe** — before signaling re-review /
      completion ready (after must-fix commits):
  ```bash
  # Fail closed on fetch: do not trust a stale origin/main tracking ref.
  if ! git fetch origin main; then
    echo "WARN: git fetch origin main failed — behindMain/mergeConflicts below are unknown (not zero/clean)."
    behindMain=unknown
    mergeConflicts=unknown
  else
    behindMain=$(git rev-list --count HEAD..origin/main)
    echo "behindMain=$behindMain"
    # Non-destructive: --write-tree exit 1 = conflicts (classic merge-tree markers are +<<<<<<<).
    # Subshell keeps set +e from enabling errexit in a persistent pane shell.
    mt_rc=0
    mt_out=$(
      set +e
      git merge-tree --write-tree --name-only HEAD origin/main 2>&1
      echo "__MT_RC:$?"
    )
    mt_rc=$(printf '%s\n' "$mt_out" | sed -n 's/^__MT_RC://p' | tail -1)
    mt_out=$(printf '%s\n' "$mt_out" | sed '/^__MT_RC:/d')
    if [ "$mt_rc" = "1" ]; then
      mergeConflicts=true
    elif [ "$mt_rc" = "0" ]; then
      mergeConflicts=false
    else
      mergeConflicts=unknown
    fi
    echo "mergeConflicts=$mergeConflicts"
    echo "$mt_out" | sed -n 's/^CONFLICT ([^)]*): Merge conflict in //p'
  fi
  ```
  **Failure path:** if `mergeConflicts=unknown`, stop and fix the probe; do not
  report the branch clean. If `mergeConflicts=true` or `behindMain` is material,
  update the PR branch using TASK.md's branch-update instructions. Fetch
  `{{PUBLICATION_BASE}}` and rebase onto `origin/{{PUBLICATION_BASE}}` with an
  explicit lease against the recorded remote PR-head SHA. The probe above still
  measures default-branch freshness; it does not select the rebase target.
  Record `behindMain`, `mergeConflicts`, and the next command used in the report.
- [ ] **10. Write report** — create `{{TASK_DIR}}/artifacts/comments-report.md` with: files changed, issue addressed, validation results, behindMain/mergeConflicts.
- [ ] **11. Write `{{TASK_DIR}}/artifacts/learnings.md`** — required packaged evidence. Write it in Learnings v1: first line `# Learnings v1`, then `- None` when there is none, or one entry per failure in this run that is likely to recur: `- <kind>: <one-line lesson>` with two-space-indented fields. Kinds: `add`, `edit` or `retire` for a review rule (`evidence: <repo> <path>:<line>`; `family: <file>.md#<section>`, or `examined: <file>.md#<section>, ...` for an add; `confirmation: run <other run id> <path>:<line>`, `fix <owner/repo#n>` or `none`, where this run's own report or review is `none`), `recipe-broken` or `recipe-missing` for a recipe, `workflow` for a template, tool or setup step. `./mark` prints the full format and warns on a malformed file.
- [ ] **12. Signal completion** — run: `{{TASK_DIR}}/mark complete --mark-last` (validates learnings, report, checklist, artifact contract)

## Recipe proof + acceptance review

Follow TASK.md for task-bound recipe proof, registered criteria, coverage and completion commands. The proof this task claims is the attempt selected in `artifacts/latest-valid-recipe-run.json`; a task-root `evidence-manifest.json` is optional and only declares extra evidence. Retain the recipe results and resolve refused checks before completing the checklist.
