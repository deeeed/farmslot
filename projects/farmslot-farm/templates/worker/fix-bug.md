---
postRunDebrief: true
---

# Fix-bug checklist

**CRITICAL: Never pause or wait for user input. Complete ALL steps in a single uninterrupted run.**

## Checklist

### Early no-change exit (before code/PR mutations)

After `mark 1`, and not before it, decide whether a code fix is still needed. If the bug is already fixed or cannot be reproduced in a valid target environment, do not create a fake commit/PR. Write `{{TASK_DIR}}/artifacts/no-change-report.md` and `{{TASK_DIR}}/artifacts/learnings.md` (in Learnings v1, as step 19 describes), then:

```bash
{{TASK_DIR}}/mark no-change --reason "<one sentence>"
```

Add `--already-fixed` when the bug is already fixed on the current branch. Use `{{TASK_DIR}}/mark blocked --reason "<one sentence>"` for branch/env/auth/device/CDP/precondition problems. Never call setup failure `not_reproducible`.

- [ ] **1. Read project docs** — read `CLAUDE.md` (root) and `apps/command-center/CLAUDE.md` to understand repo structure, conventions, and validation rules. Then run `{{TASK_DIR}}/mark start` and `{{TASK_DIR}}/mark 1`, before any other work.
- [ ] **2. Start** — `{{TASK_DIR}}/mark 2`.
- [ ] **3. Read the bug + required surfaces** — understand the issue and record **which surfaces it needs** (only what ACs require): `gateway-cli` | `command-center` | `companion-device` (Companion on sim/device: install + launch; Metro alone ≠ ready). Boot/install **only** those surfaces: `command-center` → sandbox UI + CDP; `companion-device` → Companion **installed** on slot sim/device (`companion-prepare.sh full` or install scripts if missing; verify simctl/adb); `gateway-cli` → skip boots/installs. Block if a required surface cannot be made ready. Do not start unrelated runtimes.

> **Recipe scope.** Recipes prove a protocol action through a real client endpoint — Command Center,
> CLI, gateway RPC, or `watch_logs` — not UI only. "Backend-only, so no recipe" is never valid, and
> mocked unit tests are not a substitute. See `{{recipe_quality_path}}`.

- [ ] **4. Reproduce** — write `{{TASK_DIR}}/artifacts/recipe.json` from acceptance criteria using the required `$schema: "https://farmslot.io/schemas/recipe-v1.schema.json"`, `description`, and `workflow`, then run it against current code (must fail before the fix). Use state/command actions for backend and CLI bugs; browser/device actions only for visual claims on those surfaces. Omit the recipe only when no declared project action can exercise the bug, and record the exact limitation plus replacement deterministic reproduction. Read `{{recipe_quality_path}}` first.
  ```bash
  cd {{REPO}}
  # command-center bugs only (skip when step 3 is not command-center):
  bash apps/command-center/scripts/debug-chrome.sh
  bash {{recipe_validate_wrapper}} \
    --recipe {{TASK_DIR}}/artifacts/recipe.json \
    --artifacts-dir {{TASK_DIR}}/artifacts/recipe-run-repro \
    --runtime-dir {{RUNTIME_DIR}} \
    --platform {{PLATFORM}} \
    --cdp-port {{CDP_PORT}} \
    --gateway-port {{WATCHER_PORT}} \
    --slot-id {{SLOT}} || true
  ```
- [ ] **5. Locate the root cause** — identify the exact file(s) and line(s) causing the issue.
- [ ] **6. Resolve task branch** — reuse the prepared task branch, or create it from the default branch:
  ```bash
  cd "{{REPO}}"
  # Farmslot prepare normally creates the task branch before dispatch.
  current=$(git symbolic-ref --quiet --short HEAD) || { echo "FATAL: detached HEAD" >&2; exit 1; }
  if [ "$current" = "{{BRANCH}}" ]; then
    echo "Using prepared branch $current"
  elif [ "$current" = "{{DEFAULT_BRANCH}}" ]; then
    git checkout -b "{{BRANCH}}" || exit 1
  else
    echo "FATAL: expected {{BRANCH}} or {{DEFAULT_BRANCH}}, currently on '$current'" >&2
    exit 1
  fi
  ```
- [ ] **7. Implement the fix** — make the minimal change needed. No refactoring, no cleanup beyond the fix.
  A prepared slot sandbox runs without file watchers. Only when preparation provided it and a recipe or visual proof uses it (gateway :{{WATCHER_PORT}} or its UI), reload it after editing gateway, node or UI code: `FARMSLOT_SLOT_REPO={{REPO}} bash {{NODE_SUPPORT_DIR}}/projects/farmslot-farm/setup/sandbox-dev.sh restart --gateway-port {{WATCHER_PORT}}` (it keeps the stack's watch mode). Never start a sandbox preparation did not provide.
- [ ] **8. Changed-file CI** [DETERMINISTIC: ci.local_check] - call `{{TASK_DIR}}/mark 8`. The engine runs the frozen command and records its receipt. Read the retained failure log and fix failures, then repeat this mark. Do not select or launch tests, builds, lint or validation scripts yourself.
  Run the step 4 recipe separately when one was authored; retain its result.
- [ ] **9. PR-grade proof run** (only when step 3 listed `command-center` or `companion-device`) [OPTIONAL: step 3 listed no UI or device surface, or no project action exercises the bug] — Command Center: slow + video. Companion device: real sim/device screenshots (not catalog-only). Gateway-cli-only, or no project action exercises the bug: skip with `{{TASK_DIR}}/mark 9 --skip "<why>"`.
  ```bash
  bash {{recipe_validate_wrapper}} ... --slow 2000 --record-video=full-run --task-dir {{TASK_DIR}}
  ```
- [ ] **10. Evidence** [OPTIONAL: step 3 listed no UI or device surface, or no project action exercises the bug] — inspect the selected attempt’s engine-derived screenshots/video when step 3 listed a UI/device surface. Empty media is not visual proof.
- [ ] **11. Recipe proof + acceptance review** — follow TASK.md for task-bound recipe proof, registered criteria, coverage and completion commands. The proof this task claims is the attempt selected in `artifacts/latest-valid-recipe-run.json`; a task-root `evidence-manifest.json` is optional and only declares extra evidence. Retain recipe results and resolve refused checks before continuing.
- [ ] **12. Review** — read the diff (`git diff`) against `{{review_quality_path}}`.
- [ ] **13. Blast radius** — list every caller, shared-state reader/writer, schema/doc, and test that
      references what you changed; verify each and fix sibling instances in the same pass.
- [ ] **14. Extend + re-run the recipe for anything changed since the baseline** — when step 4 authored a recipe, each fix needs a node
      proving its claim, then a full re-run; act on what it shows. Prove each new node can fail. Always check for: inline type duplication (use `@farmslot/protocol`), swallowed exceptions, unnecessary helpers, comments that restate code.
      Update affected AC verdicts and, with a recipe, regenerate `recipe-coverage.md` from `ac render` after the final proof run.

- [ ] **15. Commit** — single commit following the repo's Lore commit protocol.
- [ ] **16. Prepare local PR package** — keep the branch local; do not run `git push`, `gh pr create`, `gh pr edit`, or `gh pr comment`.
- [ ] **17. Draft PR description artifact** — write the intended PR title/body to `{{TASK_DIR}}/artifacts/pr-description.md`; the gateway publishes it only after human approval.
- [ ] **18. Optional external evidence declarations** [OPTIONAL: no external captures or comparison labels] — recipe evidence is engine-derived. Only non-recipe captures and comparison labels need the task-root declaration below. Recipe references must point into the selected attempt.
  ```json
  {
    "version": 1,
    "preferred_mode": "screenshots",
    "before_after_pairs": [
      {
        "label": "Bug before/after",
        "covers": ["ac1"],
        "before": "artifacts/before-ac1.png",
        "after": "artifacts/after-ac1.png"
      }
    ],
    "standalone": [
      { "label": "Fixed final state", "covers": ["ac2"], "file": "artifacts/after-ac2.png" }
    ],
    "omit": ["artifacts/redundant.png"],
    "videos": {
      "after": "artifacts/recipe-runs/<attempt>/videos/recipe-run.mp4",
      "preferred": true,
      "note": "Full recipe replay at 2s slow playback"
    }
  }
  ```
- [ ] **19. Write `{{TASK_DIR}}/artifacts/learnings.md`** — required packaged evidence for family retrospective and improvement. Write it in Learnings v1: first line `# Learnings v1`, then `- None` when there is none, or one entry per failure in this run that is likely to recur: `- <kind>: <one-line lesson>` with two-space-indented fields. Kinds: `add`, `edit` or `retire` for a review rule (`evidence: <repo> <path>:<line>`; `family: <file>.md#<section>`, or `examined: <file>.md#<section>, ...` for an add; `confirmation: run <other run id> <path>:<line>`, `fix <owner/repo#n>` or `none`, where this run's own report or review is `none`), `recipe-broken` or `recipe-missing` for a recipe, `workflow` for a template, tool or setup step. `./mark` prints the full format and warns on a malformed file.
- [ ] **20. Write completion signal** — run: `{{TASK_DIR}}/mark complete --mark-last` (validates learnings, pr-description, checklist, artifact contract)
      **Do NOT `/exit`.** Stay alive and idle in this session — the operator may attach at the publication gate to ask why/how questions before publish.
