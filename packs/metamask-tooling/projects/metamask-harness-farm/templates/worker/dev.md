---
id: dev/tooling
title: MetaMask harness development
flow: dev
platforms: [ios, mobile]
recipe_checks: [perps.open-home]
recipe_capture: true
runtime_capabilities: [mobile-proof]
runtime_capability_requirements: '[{"capabilityId":"mobile-proof","reason":"Baseline and candidate proof run on this slot''s owned Mobile fixture","mode":"visual"}]'
---

# MetaMask harness development

`{{REPO}}` is the harness checkout under edit. `{{OWNED_MOBILE_REPO}}` is this slot's own MetaMask Mobile checkout on the execution node, with simulator `{{IOS_SIMULATOR}}` and Metro port `{{WATCHER_PORT}}`. Never use another slot's checkout, simulator or port. This task's `mark` runs its retained published provider and pinned library, never the code you are changing. Set the proof inputs once in the slot shell: `PUBLISHED="$(bash {{NODE_SUPPORT_DIR}}/projects/metamask-harness-farm/scripts/tooling.sh published harness {{REPO}})"` is the published harness, and `RETAINED="$(bash {{NODE_SUPPORT_DIR}}/projects/metamask-harness-farm/scripts/tooling.sh retained-library harness {{REPO}} {{TASK_DIR}})"` is this task's verified retained Perps library. Every run passes `--library perps=` explicitly; never rely on a bundled or operator-configured library. For a task recipe's shape (proof targets named after the registered ACs, an `assert_output` that `proves` each one, teardown), start from the minimal task recipe in `"$PUBLISHED" help`; do not search the machine for examples.

## Checklist

- [ ] Read `{{REPO}}/CLAUDE.md`, the brief and the code you will change. Record the acceptance criteria and the prepared source head. Preserve unrelated work.
- [ ] Baseline: acquire `mobile-proof`, then run the closest recipe with `env -u RECIPE_TASK_DIR -u FARMSLOT_TASK_DIR "$PUBLISHED" run <recipe> --library perps="$RETAINED" --unbound --adapter mobile --target "{{OWNED_MOBILE_REPO}}" --device "{{IOS_SIMULATOR}}" --watcher-port {{WATCHER_PORT}} --artifacts-dir {{TASK_DIR}}/artifacts/recipe-runs/baseline`, unbound so it is never selected. It is reviewer evidence only; declare no before pair from it, since its product provenance names the Mobile checkout, not `{{REPO}}`. A new-behaviour claim must fail at its assertion, not at setup. [PROOF: artifacts/recipe-runs/baseline]
- [ ] Make the change in `{{REPO}}` only. Never write into an existing `node_modules` file; dependency changes go through `yarn install --immutable` after editing the lockfile with Yarn.
- [ ] Changed-file CI [DETERMINISTIC: ci.local_check] - call `{{TASK_DIR}}/mark 4`. The engine runs the frozen repository check and records its receipt. Read the retained log, fix failures and repeat this mark. Do not launch validation yourself.
- [ ] After-fix proof with the candidate harness selected explicitly: `RECIPE_TASK_DIR="$(cd "{{TASK_DIR}}" && pwd)" {{REPO}}/bin/mm-harness run <recipe> --library perps="$RETAINED" --adapter mobile --target "{{OWNED_MOBILE_REPO}}" --device "{{IOS_SIMULATOR}}" --watcher-port {{WATCHER_PORT}}`, with no `--artifacts-dir`: it writes a fresh attempt under `artifacts/recipe-runs/` and, when it passes, selects it in `artifacts/latest-valid-recipe-run.json`. That selected attempt is the proof this task claims; copy its `recipe.json` to `artifacts/recipe.json`. Record `"$PUBLISHED" --version`, `{{REPO}}/bin/mm-harness --version`, the harness source head and `$RETAINED` in the report. Validate the package with `recipe-validate`, inspect screenshots and retain coverage. An unavailable device or dev client is blocked, never a manual-check substitute. [PROOF: artifacts/latest-valid-recipe-run.json]
- [ ] Write `artifacts/report.md`, `artifacts/recipe-coverage.md` and `artifacts/pr-description.md` with baseline versus after-fix evidence (the PR shows only the selected attempt's captures; the baseline is for reviewers), both identities and limits. Add a `CHANGELOG.md` entry under Unreleased. Keep changes local for Gateway publication; do not push or publish. Complete with `{{TASK_DIR}}/mark complete --mark-last` only when the proof contract passes.
