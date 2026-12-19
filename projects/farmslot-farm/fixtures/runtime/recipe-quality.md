# Farmslot recipe quality — Command Center / gateway tasks

Read this before authoring `{{TASK_DIR}}/artifacts/recipe.json`.

## Contract

- Graph envelope: canonical `$schema`, required `description`, `workflow.entry`, `workflow.nodes`, and `intent` on every non-terminal executable node.
- Runner: `{{recipe_validate_wrapper}}` with `{{recipe_manifest_path}}`.
- Discovery: before authoring, inspect action names in `{{recipe_manifest_path}}`, then read only the relevant metadata/examples and existing recipes under `{{farmslot_dir}}/docs/examples/recipes/farmslot/`; reuse declared capabilities instead of guessing action names.
- Prepared-resource prerequisite: use only the resources preparation assigned to this run. The gateway owns capability discovery and leases; workers do not call `runtime.capability.*`, guess control-plane URLs, or request credentials. A catalog entry alone is not a prepared resource. If a required surface is missing or unhealthy, mark the task blocked with the resource and failed check; do not launch or install it yourself.
- Native session launcher and other signed-in UI: the default `sandbox` profile has no signed-in principal, so these never mount there. They need a slot prepared with `sandbox-auth`; the runner signs the browser in by itself. On a `sandbox` slot, mark the task blocked naming that profile instead of switching the sandbox or handling a token.
- Verify prepared Command Center resources before proof: `cd {{REPO}} && node apps/command-center/scripts/agentic/recipe-doctor.mjs --cdp-port {{CDP_PORT}} --gateway-port {{WATCHER_PORT}} --json`

> **Worktree proof — set FARMSLOT_SLOT_REPO:** When validating a branch in a slot worktree,
> `validate-recipe.sh` resolves `REPO_ROOT` as `FARMSLOT_SLOT_REPO → REPO → primary_repo`.
> If neither env var is set the script targets the operator primary checkout and recipe
> `command` nodes see the wrong branch. Always set the variable before calling the runner:
>
> ```bash
> export FARMSLOT_SLOT_REPO={{REPO}}   # the slot worktree checkout
> ```
>
> The `recipe_run` hook in `project.json` already injects this; manual invocations must do so too.

> **CDP / HUD pre-condition:** The Command Center recipe runner enables `app.hud` only when the
> recipe uses UI actions or `--record-video` is set; a pure `command`/RPC recipe without video
> runs with the HUD auto-disabled and needs no browser page. Whenever either condition holds
> (any UI node, or video evidence), a CDP-enabled Chrome instance **must** be listening on
> `--cdp-port` before the run. If a run fails with an `app.hud` error before the first
> `command` node, Chrome is not listening (or video was requested unintentionally). Check the
> assigned browser with the doctor. If it is missing or unhealthy, mark the task blocked; do not
> call lifecycle RPCs or launch Chrome directly.

> **Recording a recipe that has only `command` nodes:** without `capture-helper` the runner records
> one browser tab. With several Command Center tabs open it stops and lists them; set
> `FARMSLOT_CDP_TARGET` to the id of the tab your commands drive.

> **Clipboard:** copy buttons need a focused tab (`cdp.mjs focus <hash>`) and no permission. To read
> the clipboard back, use `cdp.mjs eval <hash> --clipboard-read "<expr>"`; the permission ends with
> that command.


- Fast validation run (no video):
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
- **PR-grade proof run** (slow + full-run MP4 — required for Command Center UI changes):
  ```bash
  cd {{REPO}}
  # First verify the prepared surfaces with the doctor above.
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
  The engine writes the attempt-local evidence manifest. No evidence sync step is required.
- Gateway replay uses the same hook via `hooks.recipe_run` in `projects/farmslot-farm/project.json`. The hook routes `cli`/web runs to Command Center and `ios`/`android` runs to Companion, but both routes must emit the same Recipe v1 package under `--artifacts-dir`: `summary.json`, `trace.json`, and `artifact-manifest.json`; copy the resolved `recipe.json` when practical.
- The standard `artifacts/recipe-run` wrapper destination allocates a fresh `artifacts/recipe-runs/<attempt>` each time. It prints the actual directory and advances `artifacts/latest-valid-recipe-run.json` after success. Old packages and media remain intact. Task artifact checks follow that pointer.
- If you need to inspect the package directly, run `cd {{REPO}} && yarn --cwd apps/command-center farmslot recipe artifacts validate {{TASK_DIR}}/artifacts/recipe-runs/<attempt>` using the directory printed by validation (append `--recipe {{TASK_DIR}}/artifacts/recipe-runs/<attempt>/recipe.json` only when that file was copied).

> **⚠ Runner resolution:** `validate-recipe.sh` always loads `run-recipe.mjs` from the
> **primary checkout** (`PRIMARY_REPO`), not the slot worktree. If the PR modifies
> `apps/command-center/scripts/agentic/run-recipe.mjs` or any file it imports, the worktree
> version will **not** be exercised via `validate-recipe.sh`. In that case replay the recipe
> directly with the worktree-local runner before publishing proof:
>
> ```bash
> mkdir -p "{{TASK_DIR}}/artifacts/recipe-runs"
> RECIPE_TASK_DIR="$(cd "{{TASK_DIR}}" && pwd)" \
> node <WORKTREE>/apps/command-center/scripts/agentic/run-recipe.mjs \
>   {{TASK_DIR}}/artifacts/recipe.json \
>   --artifacts-dir "$(mktemp -d "{{TASK_DIR}}/artifacts/recipe-runs/attempt-XXXXXXXX")" \
>   --action-manifest <WORKTREE>/docs/examples/recipes/farmslot-v1.action-manifest.json \
>   --project-root <WORKTREE> \
>   --cdp-port {{CDP_PORT}} --gateway-port {{WATCHER_PORT}}
> ```

## What a recipe proves

A recipe proves a **protocol action** works in the running system, driven through a **real client
endpoint**. Not a UI tool — "does this have a screen?" is the wrong question.

| Endpoint       | Recipe surface                                                                     | Assert with                     |
| -------------- | ---------------------------------------------------------------------------------- | ------------------------------- |
| Command Center | `ui.navigate` / `ui.press` / `ui.wait_for` / `ui.screenshot`                       | viewport-visible + screenshot   |
| CLI            | `command` → `yarn --cwd apps/command-center farmslot <cmd>`                        | `assert_output` / `assert_json` |
| Gateway RPC    | `command` → `node apps/command-center/scripts/cdp.mjs gateway <method> '<params>'` | `assert_output`                 |
| Runtime logs   | `watch_logs`                                                                       | `contains` on the emitted line  |
| Companion      | `ios`/`android` route                                                              | device screenshot               |

Assert at the level that proves the claim: screenshots prove rendering; log/RPC reads prove state and
cross-store effects. If the claim is "cancelling settles the backlog", read the backlog back — do not
screenshot a button.

> **CLI cold-start cost:** Each `yarn farmslot` (or `yarn --cwd apps/command-center farmslot`) cold
> start takes ~10–15 s. A recipe that chains multiple verbs (e.g. `run`, `pause`, `resume`) in
> separate `command` nodes pays this cost every node; a 4-verb sequence easily dominates recipe
> runtime (~6–7 min) even when the gateway RPC itself is fast. Prefer a single gateway RPC call
> via `node apps/command-center/scripts/cdp.mjs gateway <method> '<params>'` for read/mutate
> operations where possible; reserve multi-verb CLI chains for flows that must exercise the CLI UX.

Never proof:

- "Backend-only, so no recipe" — CLI, gateway RPC, and logs all reach it.
- Unit tests with mocked collaborators — they prove the function, not the wired system.
- A `#dev/*` harness fixture when the claim is that the gateway _derives_ the value.
- Asserting a call returned when the claim is its side effect on another aggregate.

## Proof rules

1. Cover every acceptance criterion with `state`, `visual`, or `mixed` proof mode. For fix-bug tasks, record the verdict and evidence with `farmslot-agent ac` and render `recipe-coverage.md` from that ledger.
2. Identify the protocol action(s) the change touches, then the client endpoint(s) that reach them.
   Drive at least one end to end.
3. UI changes require real navigation via `ui.navigate` / `ui.wait_for` / `ui.screenshot` — never inject store/DOM state.
4. Visual ACs need **viewport-visible** assertions (`expected: "visible"` or absent/hidden negatives) before screenshots.
5. Screenshot filenames should encode proof: `before-<claim>.png`, `after-<claim>.png`.
6. Assert the actual feature: if you remove the code, the recipe must fail. This is the test of whether
   the recipe proves anything — run the baseline with your change stashed.
7. State-mode proof still runs against the **running gateway**, not a test harness. `command` +
   `assert_output` against the live CLI/RPC is a first-class recipe, not a fallback.
8. **Revalidate and extend on every change.** The recipe is living proof, not a one-time gate. Any
   behaviour change — including fixes made during review rounds — needs a node covering the new claim
   and a re-run. Then act on the result: a failing node means fix the code, or fix an assertion that
   over-claims. A review fix with no recipe node is unproven.
9. **Unit tests are not a substitute for wiring.** A pure helper can be fully unit-tested while the
   code that calls it is dead. If the claim is "the panel refreshes" or "the effect fires", the recipe
   must exercise the wiring in the running app.
10. **A live graph accepts edits only to steps that have not started.** `workGraph.addNode`,
    `addNodesBatch`, `upsertEdge` and `removeNode` work on active and paused graphs; a step with a
    run refuses removal and new start links. `addEdge` still needs a planning graph. Settled and
    archived graphs take no new steps: copy one with `workGraph.clone`.
11. **Node inline scripts: prefer `node -e` over HEREDOC for proof scripts.** When writing a `command`
    node that runs a short Node.js assertion inline, use `node -e '…' <file>` rather than
    `node - <<'HEREDOC'\n…\nHEREDOC <file>`. The HEREDOC form does **not** put `<file>` on
    `process.argv[1]`; `node -e` does. For multi-line scripts use a temporary file or the
    dedicated cdp.mjs / recipe-doctor.mjs helpers.
12. **`ui.wait_for` text must not be text the HUD itself renders.** The HUD renders recipe `intent`
    strings and labels into the DOM, so an assertion on that text can pass without the real UI ever
    rendering. Choose assertion text that appears in no recipe `intent` or label.

## PR evidence package (gateway embeds this in created PRs)

The engine derives `evidence-manifest.json` inside the selected attempt from
registered screenshots, recordings and claims. The gateway freezes that attempt
and uploads its selected media. Do not write or sync recipe evidence into the
task-root manifest.

Media captured outside a recipe may keep the task-root declaration. Use the
existing `before_after_pairs`, `standalone`, `videos` and `omit` fields to label
comparisons and non-recipe captures. Paths must resolve under `artifacts/`; recipe
references must belong to the selected attempt. Preserve true-before frames from
the old implementation rather than labelling fixed-state captures as before.

Keep the PR description's Screenshots/Recordings placeholder. The gateway renders
it from the frozen selection after approval; refresh through its public RPC.

Also write `{{TASK_DIR}}/artifacts/recipe-coverage.md` (for fix-bug, derive it with `farmslot-agent ac render`). Do **not** author `recipe-quality.json` — the gateway computes recipe quality from your `recipe.json` + coverage.

Validate before `mark complete` using the artifact-check command in `TASK.md` when present (for operator-closed no-PR interactive runs, use the non-terminal recipe check in `TASK.md` rather than `--terminal complete`). If `TASK.md` has no artifact-check command, run the fallback:

```bash
node {{farmslot_dir}}/packages/agent-runtime/scripts/check-task-artifact-contract.mjs "<task-dir>" --require-recipe-coverage-if-recipe
```

## Examples

- Workspace smoke: `{{farmslot_dir}}/docs/examples/recipes/farmslot/command-center-ui.recipe.json`
- Demo banner: `{{recipe_example_banner}}`

## AC capture binding

For each visual criterion, annotate the capture node with its registered `ac` and
`role`: `before` on the clean base checkout, `after` on the committed head, or
`review` for other inspection. The engine observes the checkout source. Do not
write a source SHA or hand-edit capture bindings, claims or a publication manifest.

Keep the base execution in its own retained artifact directory. The head recipe
may consume it through the existing `--param evidenceBaseline=<package>` option,
relative to this task's artifacts. The engine retains and checks the dependency
bytes. Preserve held workspaces and previous attempts. Captures with omitted AC
or role stay Unassigned. Capturing or comparing never supplies a visual verdict.
