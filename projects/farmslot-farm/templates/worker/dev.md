---
postRunDebrief: true
---

# Feature checklist

**CRITICAL: Never pause or wait for user input. Complete ALL steps in a single uninterrupted run.**

**Publication model:** keep the workspace local-first. Do not run `git push`, `gh pr create`,
`gh pr edit`, or `gh pr comment`. The gateway will prepare a validated workspace package for
human approval, optional independent review, and CI only after publication.

### Repo boundaries — where proof artifacts live

Everything this run produces to PROVE the work — `recipe.json`, evidence, reports — lives in `{{TASK_DIR}}/artifacts/`, never scattered into the repository. Reusable recipes go only into the repo's existing recipe homes (follow current conventions for the surface you changed); never invent a new proof folder. If a ticket asks for "repeatable" validation without naming a home, keep the script in `{{TASK_DIR}}/artifacts/` and raise the destination question in your report.

## Checklist

Execute top-to-bottom. Run `{{TASK_DIR}}/mark start` and `{{TASK_DIR}}/mark 1` as soon as step 1 is done, before any other work; after each later step, run `{{TASK_DIR}}/mark N`. STOP at failures — fix before proceeding.

### Phase 1: Setup

- [ ] **1. Read requirements** — map acceptance criteria to proof mode (`state`, `visual`, `mixed`, or `review` for a criterion about the change itself: diff size, revertability, commits, branch, or PR title or labels) in this TASK file. Record **which surfaces the ticket actually needs** (choose only what ACs require; default is none extra):
  - `gateway-cli` — backend/gateway only. **Still needs a recipe** via CLI/RPC/logs (Phase 2).
  - `command-center` — Command Center browser UI (CDP / Vite)
  - `companion-device` — Companion app UX on the slot sim/device (install + launch; Metro alone is not enough)
    Recipe proof is the default for every mode; surface list decides which prepared resources step 4 verifies and which evidence Phase 5 needs.
- [ ] **2. Read project docs** — read `CLAUDE.md` (root) and `apps/command-center/CLAUDE.md`.
- [ ] **3. Start** — `{{TASK_DIR}}/mark 3`.
- [ ] **4. Confirm required prepared surfaces only** — verify only what step 1 listed. Prepare provides the declared resources; the gateway owns capability leases. Do not call `runtime.capability.*`, guess control-plane URLs, request credentials, or start/install resources from the worker. If a required surface is missing or unhealthy, run `{{TASK_DIR}}/mark blocked --reason "<resource and failed check>"` and stop.
  - **`command-center` only when listed:**
    ```bash
    cd {{REPO}}
    node apps/command-center/scripts/agentic/recipe-doctor.mjs --cdp-port {{CDP_PORT}} --gateway-port {{WATCHER_PORT}} --slot-id {{SLOT}} --json
    ```
    If the doctor fails, mark blocked with its failure. Do not launch the sandbox or Chrome directly.
  - **`companion-device` only when listed:** verify the Companion bundle is installed and launchable on the assigned sim/device with `simctl listapps` / `adb`. A healthy prepare or listening Metro alone does not prove installation. If the app is missing or unhealthy, mark blocked; do not invoke prepare or install scripts directly.
  - **`gateway-cli` only:** skip UI/device checks.
- [ ] **5. Resolve task branch** — reuse the prepared task branch, or create it from the default branch:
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

### Phase 2: Baseline recipe (all executable ACs)

**A recipe proves a protocol action through a real client endpoint** — Command Center (`ui.*`), CLI
(`command` → `farmslot …`), gateway RPC (`command` → `cdp.mjs gateway …`), logs (`watch_logs`), or
Companion. Not UI-only. Assert at the level that proves the claim: screenshots for rendering, log/RPC
reads for state and cross-store effects. Never proof: "backend-only"; mocked unit tests; a `#dev/*`
fixture when the claim is that the gateway _derives_ the value; asserting a call returned when the
claim is its side effect. Endpoint/assertion table: `{{recipe_quality_path}}`.

Skip Phase 2 only when no manifest action reaches the change through **any** endpoint above; state
the limitation and replacement validation here, then skip the recipe steps (6, 7, 13-17 and 18) with
`{{TASK_DIR}}/mark N --skip "<why>"`.

- [ ] **6. Write `{{TASK_DIR}}/artifacts/recipe.json`** [OPTIONAL: no manifest action reaches the change] — cover all acceptance criteria using manifest actions from `{{recipe_manifest_path}}`. The document must include the required `$schema: "https://farmslot.io/schemas/recipe-v1.schema.json"`, `description`, and `workflow`. For modifications, the recipe should fail on current code before your fix.
- [ ] **7. Baseline recipe run** [OPTIONAL: no manifest action reaches the change] — must exit non-zero on unfixed code (or document `Baseline: N/A — purely additive` with rationale):
  ```bash
  cd {{REPO}}
  bash {{recipe_validate_wrapper}} \
    --recipe {{TASK_DIR}}/artifacts/recipe.json \
    --artifacts-dir {{TASK_DIR}}/artifacts/recipe-run-baseline \
    --runtime-dir {{RUNTIME_DIR}} \
    --platform {{PLATFORM}} \
    --cdp-port {{CDP_PORT}} \
    --gateway-port {{WATCHER_PORT}} \
    --slot-id {{SLOT}}
  ```

### Phase 3: Implement

- [ ] **8. Implement** — types in `packages/protocol`, gateway logic in `services/gateway`, UI in `apps/command-center/ui`.
      Run only the files you touched: `node scripts/quality/run-tsx-tests.mjs --cwd <package> --tsconfig tsconfig.json <file>...`; step 12 runs `ci:local`.
      Never run the unsharded `yarn workspace @farmslot/gateway test` locally: it outlives the idle timeout on farm hosts, and PR CI runs it in 9 shards.
      After editing `packages/protocol` or `packages/agent-runtime`, rebuild its `dist/` (`yarn workspace @farmslot/protocol build` or `yarn workspace @farmslot/agent-runtime build`) before testing a package that imports it.
      A prepared slot sandbox runs without file watchers. Only when preparation provided it and a recipe or visual proof uses it (gateway :{{WATCHER_PORT}} or its UI), reload it after editing gateway, node or UI code: `FARMSLOT_SLOT_REPO={{REPO}} bash {{NODE_SUPPORT_DIR}}/projects/farmslot-farm/setup/sandbox-dev.sh restart --gateway-port {{WATCHER_PORT}}` (it keeps the stack's watch mode). Never start a sandbox preparation did not provide.
- [ ] **9. Unit tests** [OPTIONAL: the change adds no gateway logic] — add `node:test` coverage for new gateway logic.

### Phase 4: Self-review (before validation)

Review here, while a finding is cheap to fix; steps 12-17 then validate and prove the reviewed code.

- [ ] **10. Self-review** — read the diff against `{{review_quality_path}}` antipatterns (no inline protocol duplication or comment noise) and write `{{TASK_DIR}}/artifacts/review.md` with the `## Diff scope` table TASK.md describes. Fix each finding before step 11.
- [ ] **11. Domain review** [PROOF: subtasks/fs-review.md] — register the Farmslot domain review skill as this step's child and work its rows into `artifacts/review.md`:
  ```bash
  cd {{REPO}}
  {{TASK_DIR}}/mark sub start fs-review --step 11 --from .agents/skills/fs-review-pr/SKILL.md
  {{TASK_DIR}}/mark sub fs-review <rows>  # mark the rows listed in the registered child (n or 2,4-6)
  {{TASK_DIR}}/mark sub fs-review complete --mark-last --report artifacts/review.md
  ```
  `complete --mark-last` ticks the last row and this step; `mark 11` alone is refused until the child is registered, and completion requires its settled signal and `artifacts/review.md`. Fix every BLOCKER first.

### Phase 5: Validate

- [ ] **12. Changed-file CI** [DETERMINISTIC: ci.local_check] - call `{{TASK_DIR}}/mark 12`. The engine runs the frozen command and records its receipt. Read the retained failure log and fix failures, then repeat this mark. Do not select or launch tests, builds, lint or validation scripts yourself.
- [ ] **13. Recipe regression (fast)** [OPTIONAL: no manifest action reaches the change] — must exit 0 after the fix (no video):
  ```bash
  cd {{REPO}}
  bash {{recipe_validate_wrapper}} \
    --recipe {{TASK_DIR}}/artifacts/recipe.json \
    --artifacts-dir {{TASK_DIR}}/artifacts/recipe-run \
    --runtime-dir {{RUNTIME_DIR}} \
    --platform {{PLATFORM}} \
    --cdp-port {{CDP_PORT}} \
    --gateway-port {{WATCHER_PORT}} \
    --slot-id {{SLOT}}
  ```

### Phase 6: PR-grade recipe evidence

Steps 14 and 15 apply only when step 1 listed a UI/device surface (Command Center UI or Companion device ACs): for a `gateway-cli`-only run, skip each with `{{TASK_DIR}}/mark N --skip "<why>"`. Steps 16 and 17 apply to every run with a recipe. For `command-center`, keep the CDP video path below. For `companion-device`, capture real device/sim screenshots (not catalog-only HTML) into `artifacts/` and list them in `evidence-manifest.json`.

- [ ] **14. Proof run with video** [OPTIONAL: step 1 listed no UI or device surface, or no manifest action reaches the change] — slow playback + full-run MP4 for publication:
  ```bash
  cd {{REPO}}
  bash {{recipe_validate_wrapper}} \
    --recipe {{TASK_DIR}}/artifacts/recipe.json \
    --artifacts-dir {{TASK_DIR}}/artifacts/recipe-run \
    --runtime-dir {{RUNTIME_DIR}} \
    --platform {{PLATFORM}} \
    --cdp-port {{CDP_PORT}} \
    --gateway-port {{WATCHER_PORT}} \
    --slot-id {{SLOT}} \
    --slow 2000 \
    --record-video=full-run \
    --task-dir {{TASK_DIR}}
  ```
  The engine writes the selected attempt's `evidence-manifest.json`; no evidence sync step is needed.
- [ ] **15. Validate screenshots (HARD GATE)** [OPTIONAL: step 1 listed no UI or device surface, or no manifest action reaches the change] — Read each screenshot referenced by `evidence-manifest.json` via the Read tool. The claimed UI must be visible — not off-screen, wrong route, or generic shell. Re-run step 14 if not.
- [ ] **16. Check the selected attempt’s `evidence-manifest.json`** (the attempt named in `artifacts/latest-valid-recipe-run.json`; completion refuses attempts nothing selects) [OPTIONAL: no manifest action reaches the change] — the engine generated the retained paths, including screenshots and video for a UI/device run. Keep those original paths. Use an optional task-root declaration only for external captures or comparison labels.
- [ ] **17. Recipe coverage** [OPTIONAL: no manifest action reaches the change] — `recipe-coverage.md` (gateway computes recipe-quality). Visual ACs cannot be `pass` without screenshot/video proof.

### Phase 7: Report + package

- [ ] **18. Extend + re-run the recipe for anything you changed since Phase 2** [OPTIONAL: no manifest action reaches the change] — every review or review fix
      needs a node proving its claim, then a full re-run. Act on the result: failing node means fix the code, or fix an
      assertion that over-claims. Prove each new node can fail before trusting it. Unit tests do not cover wiring.
- [ ] **19. Commit** — atomic commit(s) following Conventional Commits.
- [ ] **20. Write `{{TASK_DIR}}/artifacts/pr-description.md`** — include root cause, fix summary, test results, and retained evidence paths from `evidence-manifest.json`. Include `## **Screenshots/Recordings**` placeholder (`_Evidence will be added after upload._`); gateway replaces from `evidence-manifest.json`. Append `## **Validation Recipe**` with `recipe.json` in a `<details>` block when present.
- [ ] **21. Write `{{TASK_DIR}}/artifacts/learnings.md`** — required packaged evidence for family retrospective and improvement. Write it in Learnings v1: first line `# Learnings v1`, then `- None` when there is none, or one entry per failure in this run that is likely to recur: `- <kind>: <one-line lesson>` with two-space-indented fields. Kinds: `add`, `edit` or `retire` for a review rule (`evidence: <repo> <path>:<line>`; `family: <file>.md#<section>`, or `examined: <file>.md#<section>, ...` for an add; `confirmation: run <other run id> <path>:<line>`, `fix <owner/repo#n>` or `none`, where this run's own report or review is `none`), `recipe-broken` or `recipe-missing` for a recipe, `workflow` for a template, tool or setup step. `./mark` prints the full format and warns on a malformed file.
- [ ] **22. Artifact contract** — the pinned checker against the frozen contract, so the skips it declares pass:
  ```bash
  cd {{REPO}}
  {{ARTIFACT_CHECK_CMD}} "{{TASK_DIR}}" --contract "{{TASK_DIR}}/inputs/worker-terminal-contract.json" --terminal complete --require-recipe-coverage-if-recipe --require-acceptance-status
  ```
  Fix every failure, then re-run it.
- [ ] **23. Signal completion**:
  ```bash
  {{TASK_DIR}}/mark complete --mark-last
  ```
  `./mark complete --mark-last` validates learnings, pr-description, checklist completion, and artifact contract.
  **Do NOT `/exit`.** Stay alive for the publication gate.

## Recipe rules

- Use only manifest-declared actions.
- Never inject UI/store state to manufacture proof — drive the real flow via recipe/CDP.
- If you remove your code, the recipe must fail.
- Boot/install only surfaces step 1 required — no opportunistic Companion or CC bring-up.
- Companion/mobile ACs (`companion-device`): app must be installed on the slot device before proof; use the same `{{recipe_validate_wrapper}}` / companion capture path for device evidence, not catalog-only stubs.

## Recipe proof + acceptance review

Follow TASK.md for task-bound recipe proof, registered criteria, coverage and completion commands. Retain the recipe results and resolve refused checks before completing the checklist.
