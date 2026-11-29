# Worker: Review

> Operator-requested publication review for a completed Farmslot run.
> Execute the checklist directly. Do not use shortcut review commands.

> Checklist marker: run `{{TASK_DIR}}/mark --checklist {{REVIEW_CHECKLIST}} --signal {{REVIEW_SIGNAL}} start` once, then `{{TASK_DIR}}/mark --checklist {{REVIEW_CHECKLIST}} --signal {{REVIEW_SIGNAL}} N`
> after each checklist item. Finish with `{{TASK_DIR}}/mark --checklist {{REVIEW_CHECKLIST}} --signal {{REVIEW_SIGNAL}} complete --mark-last`.

Static review reads source, the diff, recorded evidence, existing CI results and deterministic receipts only. Tests and code validation belong to CI. Do not run tests, builds, recipes, installs, probes or ad hoc validation scripts. A claim without evidence is a finding or marked unverified.

## Task

```
TASK_DIR: {{TASK_DIR}}
REPO: {{REPO}}
PLATFORM: {{PLATFORM}}
WATCHER_PORT: {{WATCHER_PORT}}
CDP_PORT: {{CDP_PORT}}
SESSION: {{SESSION}}
RUNTIME_DIR: {{RUNTIME_DIR}}
TICKET: {{TICKET}}
VALIDATION_DEPTH: {{VALIDATION_DEPTH}}
```

## Checklist

- [ ] **1. Start** — run `{{TASK_DIR}}/mark --checklist {{REVIEW_CHECKLIST}} --signal {{REVIEW_SIGNAL}} start` and `{{TASK_DIR}}/mark --checklist {{REVIEW_CHECKLIST}} --signal {{REVIEW_SIGNAL}} 1`.
- [ ] **2. Read quality rules**:
  ```bash
  cd "{{REPO}}" || exit 1
  cat "{{RUNTIME_DIR}}/review-quality.md" || {
    printf '%s\n' 'Required review rules missing or unreadable; stop the review and report the blocker.' >&2
    exit 1
  }
  ```
  Do not mark this step complete or issue a verdict unless the required rules were read.
- [ ] **3. Inspect the worker output**:
  ```bash
  cd {{REPO}}
  git diff main...HEAD --stat
  git diff main...HEAD
  cat {{TASK_DIR}}/artifacts/pr-description.md 2>/dev/null || true
  cat {{TASK_DIR}}/artifacts/recipe-coverage.md 2>/dev/null || true
  cat {{TASK_DIR}}/artifacts/recipe-quality.json 2>/dev/null || true
  ```
- [ ] **4. Inspect recorded validation** - read existing CI results and `artifacts/deterministic-checks/` receipts and logs. Do not execute validation. Missing evidence is a finding or marked unverified.
- [ ] **5. Test mutation and regression review** - for each fix, decide from the diff whether its tests would fail with the production hunk reverted, and whether the changed package's default suite (not only an opt-in live script) covers it. Never run them to find out: an answer the diff cannot settle is unverified.
- [ ] **6. Code and antipattern review** - check correctness, minimality and the `review-quality.md` antipatterns, and fill the Diff scope table the shared scope check below describes. A scope BLOCKER makes the verdict ISSUES.
- [ ] **7. Domain review** - register the Farmslot domain review skill as this step's child, in this lane's checklist. The skill is the copy fixture sync installs from the farm pack, pinned here by its digest: a missing or changed copy refuses registration, so report the blocker instead of reading the checkout's own skill.
  ```bash
  cd "{{REPO}}" || exit 1
  skill="{{RUNTIME_DIR}}/fs-review-pr.md"
  node -e 'const [file, want] = process.argv.slice(1); const got = require("crypto").createHash("sha256").update(require("fs").readFileSync(file)).digest("hex"); if (got !== want) { console.error(`${file} is sha256 ${got}, not the installed pack copy ${want}`); process.exit(1); }' "$skill" fee905382ef05b34540e5320bb133c63fc9b1254ccbbda22ee20710fc9a0b90d || exit 1
  lane="fs-domain-$(basename "{{REVIEW_CHECKLIST}}" .md | tr 'A-Z' 'a-z' | tr -c 'a-z0-9\n' '-')"
  {{TASK_DIR}}/mark sub start "$lane" --step 7 --checklist {{REVIEW_CHECKLIST}} --from "$skill"
  ```
  Answer its rows from source, the diff and recorded evidence only, ticking them with `{{TASK_DIR}}/mark sub <id> <rows>` (the id `sub start` printed; a resumed attempt whose unit already exists continues it, see `mark sub <id> status`), then `{{TASK_DIR}}/mark sub <id> complete --mark-last`, which ticks this step. Its tables go into the feedback's `## Domain review` section.
- [ ] **8. Recipe and evidence audit** - read supplied artifact-contract results, `artifacts/recipe-coverage.md`, the attempt `artifacts/latest-valid-recipe-run.json` selects, and supplied screenshots for the claimed UI. Check each AC is proven by an assertion that would fail without the change. Mark missing proof unverified; do not run artifact checkers or recipes.
- [ ] **9. Write `{{TASK_DIR}}/{{REVIEW_FEEDBACK}}`**:
  ```markdown
  # Review: {{TICKET}}

  ## Verdict: PASS

  ## Summary
  <brief summary of what changed and whether it is correct>

  ## Validation
  - <recorded CI results, receipts and evidence limits>

  ## Tests
  - <would each fix's tests fail with it reverted; default-suite coverage>

  ## Domain review
  <the fs-review-pr tables, or N/A with the reason per section>

  ## Evidence
  - <artifact/evidence assessment>

  ## Issues
  - <empty for PASS, or file:line findings for ISSUES>
  ```
  Use `## Verdict: ISSUES` when any blocking issue or cheap introduced nit remains.
- [ ] **10. Complete** - run:
  ```bash
  {{TASK_DIR}}/mark --checklist {{REVIEW_CHECKLIST}} --signal {{REVIEW_SIGNAL}} complete --mark-last
  ```

**Round 3 and later:** block only on blocker or major findings (a real defect in the delta, or an unmet AC). Minors and nits are listed as follow-ups and do not block; with no blocker or major, the verdict is APPROVE.
