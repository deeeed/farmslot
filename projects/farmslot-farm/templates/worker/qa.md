---
id: qa/default
title: Farmslot runtime validation
flow: qa
platforms: [cli, web, ios, android]
postRunDebrief: true
---

# Farmslot QA checklist

Validate the assigned source and acceptance criteria. This is QA in validation
mode: keep source and branch unchanged. Do not commit, push or publish a PR.
Use `{{TASK_DIR}}/mark N` after each completed step. A blocked prerequisite or
failed smoke must remain a failure with retained evidence.

## Checklist

### Scope

- [ ] Read TASK.md, `inputs/qa.json`, root CLAUDE.md and the project quality contracts at `{{recipe_quality_path}}` and `{{review_quality_path}}`. Freeze top-level `baseSha` and `headSha`, requested criteria and included/excluded changes in `artifacts/qa-scope.json`. Verify the prepared HEAD matches the admitted source; refuse drift. Start this task with `{{TASK_DIR}}/mark start`.
- [ ] Map each criterion to a CLI/RPC, Command Center or Companion recipe assertion. Select only the required surfaces and record their allocated ports and borrowed/run-owned resources. Health-check them using the declared project hooks. Acquire required runtime capabilities through the public gateway before starting them; missing authority or unhealthy prerequisites block QA. Never copy operator credentials or reset borrowed state.

### Runtime proof

- [ ] Author `artifacts/recipe.json` using the existing Recipe v1 manifest at `{{recipe_manifest_path}}`. Use `freezeRecipeSuiteScope` from `@farmslot/recipe-runner` to freeze the selected case IDs, including the non-financial smoke. Each suite case contains only `{ id }`. Record the criterion mapping in `artifacts/recipe-coverage.md`. Run the smoke as the first standalone suite case. For each declared case, invoke `env -u RECIPE_TASK_DIR -u FARMSLOT_TASK_DIR FARMSLOT_SLOT_REPO="{{REPO}}" bash "{{recipe_validate_wrapper}}"` with the platform and slot ports. Pass an absolute slot path for `--recipe` (for the smoke, `--recipe "{{REPO}}/{{TASK_DIR}}/artifacts/recipe.json"`) and set `--artifacts-dir "{{REPO}}/{{TASK_DIR}}/artifacts/suite/cases/<case-id>"` with the frozen case ID and omit `--task-dir`. Inspect assertions, trace and captures. UI evidence must show the recipe HUD. CLI/RPC proof must assert the resulting state. Retain a failed smoke and stop before broader validation.
- [ ] Execute the remaining attainable cases through the same standalone route. Keep the smoke's package and retain a separate complete package and cleanup evidence for each case. Use `finalizeRecipeSuite` from `@farmslot/recipe-runner` with `outputDir: "{{REPO}}/{{TASK_DIR}}/artifacts/suite"` to retain the standard suite scope and result. Record uncovered criteria and unavailable surfaces explicitly. An empty suite cannot pass.

### Results

- [ ] Assess the frozen criteria as PASS, FAIL or UNTESTABLE against executed assertions and inspected evidence. Write `artifacts/recipe-coverage.md`, `artifacts/evidence-manifest.json` and `artifacts/report.html`, including source/provider revisions, failed attempts, coverage gaps and cleanup. Write `artifacts/qa-result.json` exactly as the generated TASK.md QA-input contract requires, binding the admitted profile/inputs, source and scope/suite digests. Set `suitePath` to `suite`, map each executed case to `suite/cases/<case-id>` in `packages`, and bind `smoke.caseId` and `smoke.proofTarget` to the executed smoke case and its proven recipe target. Use the installed protocol's `digestRecipeDocument` for digests; do not invent evidence or counters.
- [ ] Confirm HEAD and tracked files remain unchanged and run-owned cleanup completed while borrowed resources remain intact. Retain `artifacts/retrospective.md` and `artifacts/learnings.md` (in Learnings v1; `./mark` prints the format). Complete with `{{TASK_DIR}}/mark complete --mark-last` only when the QA artifact contract and deterministic check pass. Otherwise write the partial report and mark blocked with the exact missing prerequisite or failed criterion.
