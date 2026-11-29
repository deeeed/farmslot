---
title: Write a recipe
---

# Write a recipe

Start from working code instead of recalling the schema.

```sh
farmslot recipe run --list --adapter <adapter> --json
farmslot recipe run <closest-recipe> --describe --adapter <adapter> --json
```

These run inside a registered Farmslot project. Outside one, add `--project-root .` and `--library-source <name>=<library>`, and pass the platform as `--platform <adapter>`; running a recipe there also needs `--action-manifest` and `--artifacts-dir`.

Call the closest recipe when its graph already fits. Copy it only when the workflow itself must change, then edit only the nodes required by the claim. Use the project's runner to search its strict action manifest and inspect exact action schemas; action discovery is project-owned.

## Minimal recipe

```json
{
  "$schema": "https://farmslot.io/schemas/recipe-v1.schema.json",
  "description": "Prove the selected runtime is ready.",
  "workflow": {
    "entry": "status",
    "nodes": {
      "status": {
        "action": "app.status",
        "intent": "Confirm the selected runtime is ready.",
        "next": "done"
      },
      "done": { "action": "end", "status": "pass" }
    }
  }
}
```

Required root fields are `$schema` and `workflow`. Use optional `description` for human context, `paramsSchema` for reusable inputs, `call` for composition, `proofTargets` for explicit claims, and `workflow.teardown` only when cleanup must be guaranteed.

Every non-terminal node needs a short human-facing `intent`. UI intent describes the visible outcome; selectors, routes, keys, and action names remain in parameters.

Action parameters are sibling fields beside `action`, `intent`, and the transition. Only a `call` node uses `params` to pass values into another recipe.

## Non-UI criteria

Run the project's real test command, then assert its recorded exit code. Put
`proves` on the assertion:

```json
{
  "$schema": "https://farmslot.io/schemas/recipe-v1.schema.json",
  "proofTargets": [{ "id": "AC-1", "claim": "The project tests pass." }],
  "workflow": {
    "entry": "tests",
    "nodes": {
      "tests": {
        "action": "command",
        "cmd": "npm test",
        "allow_failure": true,
        "intent": "Run the project tests.",
        "next": "check"
      },
      "check": {
        "action": "assert_output",
        "source": "tests",
        "assert": { "path": "$.exitCode", "operator": "eq", "value": 0 },
        "intent": "Confirm the tests passed.",
        "proves": ["AC-1"],
        "next": "done"
      },
      "done": { "action": "end", "status": "pass" }
    }
  }
}
```

`allow_failure` retains non-zero results so the assertion can disprove the claim.
Choose the actual project command; printing a success marker is not a test of the
application.

For a log criterion, read the application's log with `command` and follow it with
`assert_output` using `source` and `contains`. Check the actual expected line,
not the command's exit code alone. Navigation and screenshots cannot replace an
assertion of non-UI state.

`assert_file` with a non-empty `contains` checks a project-relative file and
retains the path, expected text and actual match. Its executed content check can
prove a state claim without an indexed artifact or a `proof` category. Existence
alone does not prove contents. See
[Amendment 5](../reference/recipe-protocol-v1.md#amendment-5-file-content-proof-assertions).

## JSON artifact proof

`index_artifacts` copies `projectRoot/<path>` to `artifactsDir/<path>`, preserving
subdirectories, and registers that relative path. A `command` node can instead
write proof files straight into the attempt through `$RECIPE_ARTIFACTS_DIR`, the
absolute attempt directory; when `<path>` is not in the project, `index_artifacts`
registers the attempt file in place. Absolute paths must resolve inside the project
or the attempt, and paths that resolve outside both are refused. `assert_json` also reads the
project-relative file. To use its result as claim proof, the attempt's manifest
must contain the exact literal `assert_json.path` with `category: "proof"`.

For a declared `AC-1` and a generated `reports/state.json`, add these entries to
`workflow.nodes`, ending at your existing `done` node:

```json
{
  "index-state": {
    "action": "index_artifacts",
    "artifacts": [{ "path": "reports/state.json", "type": "json", "category": "proof" }],
    "intent": "Retain the generated state report",
    "next": "check-state"
  },
  "check-state": {
    "action": "assert_json",
    "path": "reports/state.json",
    "assert": { "path": "$.ready", "operator": "eq", "value": true },
    "proves": ["AC-1"],
    "intent": "Confirm the report records ready state",
    "next": "done"
  }
}
```

The retained copy is `artifactsDir/reports/state.json`, not
`artifactsDir/state.json`. Indexing a string such as `"reports/state.json"` leaves
its category unset; `category: "validation"` is also insufficient for JSON claim
proof. Use the exact registered spelling in `assert_json.path`: indexing
`./reports/state.json` normalizes the manifest path to `reports/state.json`, so
that is the literal assertion path to use.

## Validate

```sh
farmslot recipe lint ./proof.recipe.json --action-manifest <manifest.json> --task-dir <task>
farmslot recipe run ./proof.recipe.json --adapter <adapter>
```

`lint` runs nothing. It reports schema and manifest findings, `proofTargets`
claims that differ from the task's registered criteria (with both texts), and
command nodes with unterminated quotes or a `node -e` payload that its own
single quotes split or that does not compile. Required parameters are left to the
run. Omit `--task-dir` outside a task. Every run records the checkout it ran
against as `sourceCommit`, `sourceDirty` and `sourceRoot` in
`recipe-invocation.json` and `summary.json`.

Read the trace and actual evidence. A passing command is not sufficient when the claim is visual or runtime-specific.

See [Recipe Protocol v1](../reference/recipe-protocol-v1.md) for the complete contract.
