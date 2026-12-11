# Worker: Review Fix Pass

> Review found issues. Fix them, bring the branch up to date, verify, update artifacts and commit locally. Never `git push`: the publication gate publishes the branch.

> **Checklist/signal target:** Always run `{{TASK_DIR}}/mark --checklist REVIEW-FIX.md --signal REVIEW-FIX-SIGNAL.json …`. This explicit target survives nested review recovery and keeps progress visible even if the ambient worker checklist changes.
> **Checklist marker:** Start with `{{TASK_DIR}}/mark --checklist REVIEW-FIX.md --signal REVIEW-FIX-SIGNAL.json start`. After each item, replace `…` with its visible 1-based step number. Terminal actions use the same prefix followed by `complete`, `no-change --reason "…"`, or `blocked --reason "…"` (never hand-write a signal file).

**CRITICAL: Never pause or wait for user input. Complete ALL steps. After each step, run the explicit checklist/signal marker above. Manually editing a checkbox does not emit the progress signal.**

---

## Task

```
TASK_DIR: {{TASK_DIR}}
REPO: {{REPO}}
TICKET: {{TICKET}}
```

## Issues Found by Review

{{ISSUES}}

---

## Scope Discipline — READ FIRST

**Smallest diff that fixes the real cause.** No bandages, no refactors.

- Diagnose first: state the root cause to yourself in one sentence BEFORE editing. If you can't, re-read until you can.
- Fix the cause, not the symptom. Null-checks hiding the bug, try/catch swallowing errors, one-call special-cases = bandages, not fixes.
- Touch ONLY flagged files/lines. No drive-by cleanups, renames, reformatting, or new abstractions.
- Don't apply a change just to silence the reviewer. If the prescription is wrong, write the correct fix and note why in `report.md`.
- Each iteration shrinks the issue list, not the diff. Scope creep gets rejected.
- If the real fix needs broader changes, run `{{TASK_DIR}}/mark --checklist REVIEW-FIX.md --signal REVIEW-FIX-SIGNAL.json blocked --reason "..."` with a one-line reason — don't ship a regression to close the loop, and never hand-write the signal file.

---

## Checklist

> If the review issues turn out to require no code changes, write `{{TASK_DIR}}/artifacts/no-change-report.md` explaining why before running `{{TASK_DIR}}/mark --checklist REVIEW-FIX.md --signal REVIEW-FIX-SIGNAL.json no-change --reason "..."`.

### Fix (steps 1-4)

- [ ] **1. Start** — run the explicit checklist/signal marker with `start`, followed by `1`.
- [ ] **2. Read the review feedback** — Read every lane feedback file below and understand each issue.

{{REVIEW_FEEDBACK_FILES}}

- [ ] **3. Fix each issue:**
      For each issue above:
  - Open the file, make the smallest possible fix
  - Diff discipline: only the lines required by the issue. Nothing more.
- [ ] **4. Commit the fixes locally:**
  ```bash
  cd {{REPO}}
  git add -A && git commit -m "fix: address review findings for {{TICKET}}"
  ```
  Conventional Commits; never `--amend`; never commit secrets or `{{TASK_DIR}}` contents into the repo. Do not push.

### Branch freshness (step 5) — HARD GATE

Bring the branch up to date with `origin/main` **before** the local check and any recipe re-run,
so a merge never invalidates the receipts and evidence those steps record.

- [ ] **5. Branch freshness: behind-main + merge-tree conflict probe** — after the fix commit:
  ```bash
  cd {{REPO}}
  # Fail closed on fetch: do not trust a stale origin/main tracking ref.
  if ! git fetch origin main; then
    echo "WARN: git fetch origin main failed — behindMain/mergeConflicts below are unknown (not zero/clean)."
    behindMain=unknown
    mergeConflicts=unknown
  else
    behindMain=$(git rev-list --count HEAD..origin/main)
    echo "behindMain=$behindMain"
    # Non-destructive conflict probe (does not update the index or working tree).
    # git merge-tree --write-tree: exit 0 = clean, exit 1 = conflicts; --name-only lists paths.
    # Classic merge-tree $(merge-base) form prints +<<<<<<< markers and is NOT reliable with ^-anchored greps.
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
  **Failure path (must fix before step 6):**
  - If `mergeConflicts=unknown`, stop and fix the probe; do not continue or report the branch clean.
  - If `mergeConflicts=true` **or** `behindMain` is above the project threshold (default: any
    behindMain > 0 when continuing a re-review loop), run `git merge origin/main`, resolve the
    conflicts and commit the merge locally. Use `git rebase origin/main` instead only when the
    project standardizes on it (`merge_main_strategy: rebase` / BRANCH_UPDATE_STRATEGY).
  - Record `behindMain`, `mergeConflicts`, conflict path samples, and the concrete next command you
    ran in `{{TASK_DIR}}/artifacts/report.md`.
  - Do **not** continue while merge conflicts remain unresolved.

### Verify (steps 6-7)

- [ ] **6. Changed-file CI** [DETERMINISTIC: ci.local_check] - call `{{TASK_DIR}}/mark --checklist REVIEW-FIX.md --signal REVIEW-FIX-SIGNAL.json 6`. The engine runs the frozen command and records its receipt. Read the retained failure log, fix and commit the failures, then repeat this mark. Do not select or launch tests, builds, lint or validation scripts yourself.
- [ ] **7. Recipe re-run** [OPTIONAL: the task has no recipe, or the live recipe re-run is not required below] — decide from the task's records, in this order:
  1. **No recipe.** Without `{{TASK_DIR}}/artifacts/recipe.json` (the run skipped recipe proof under its own checklist), skip with `--skip "no recipe in this task"`.
  2. **Base.** Use the `git_ref` of a clean `product-provenance.json` in the attempt `artifacts/latest-valid-recipe-run.json` selects. A direct CLI attempt records none: then use the reviewed head this fix started from, the `FARMSLOT_CI_BASE_REF` the gateway froze into step 6's command in `inputs/worker-terminal-contract.REVIEW-FIX.json`. With neither, re-run.
  3. **Re-run** with the recipe command TASK.md names when `git diff --name-only <base>..HEAD` (the fix commits and the step-5 merge or rebase) changes behavior a recipe node exercises, when a finding asked for a new node (extend `{{TASK_DIR}}/artifacts/recipe.json` first), or when `artifacts/evidence-manifest.json` declares any screenshot or recording inside a `recipe-runs/` attempt other than the selected one. Publication accepts such media, after or before alike, only when the selected attempt carries the clean published head.
     A prepared slot sandbox runs without file watchers. Only when preparation provided it and a recipe or visual proof uses it (gateway :{{WATCHER_PORT}} or its UI), reload it after editing gateway, node or UI code: `FARMSLOT_SLOT_REPO={{REPO}} bash {{NODE_SUPPORT_DIR}}/projects/farmslot-farm/setup/sandbox-dev.sh restart --gateway-port {{WATCHER_PORT}}` (it keeps the stack's watch mode). Never start a sandbox preparation did not provide.
  4. **Otherwise** the range is doc, comment, formatting or unit-test-only, and the live re-run is required only when step 3 says so. When the selected attempt has `product-provenance.json`, write `{{TASK_DIR}}/artifacts/no-rerun.json` as `{"decision": "no-rerun", "reason": "<base>..HEAD: <why no exercised behavior changed>"}` so the artifact check accepts the moved HEAD. Then skip with `--skip "<same reason>"`.

### Update artifacts (steps 8-10)

- [ ] **8. Append to report.md** — add a "Review Fixes" section to `{{TASK_DIR}}/artifacts/report.md`:

  ```markdown
  ## Review Fixes

  - <file:line> — <what you fixed>
  ```

- [ ] **9. Refresh the PR description** — if the fixes changed behavior, tests, or
      validation evidence, update `{{TASK_DIR}}/artifacts/pr-description.md` to match
      (local artifact only; the pipeline owns publication).

- [ ] **10. Signal completion** — the task's pinned `mark` runs the artifact contract for this checklist, its signal and its frozen contract (`inputs/worker-terminal-contract.REVIEW-FIX.json`) before it records completion:
  ```bash
  {{TASK_DIR}}/mark --checklist REVIEW-FIX.md --signal REVIEW-FIX-SIGNAL.json complete --mark-last
  ```
  If it refuses, fix each reported failure and run it again.

## Recipe proof + acceptance review

Follow TASK.md for task-bound recipe proof, registered criteria, coverage and completion commands. The proof this task claims is the attempt selected in `artifacts/latest-valid-recipe-run.json`; a task-root `evidence-manifest.json` is optional and only declares extra evidence. Retain the recipe results and resolve refused checks before completing the checklist.
