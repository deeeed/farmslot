# Add recipe support to a project

Use the smallest integration that can prove one real project behavior.

## 1. Define the runner boundary

Provide a command that accepts:

- recipe path or library id;
- project root;
- artifact directory;
- adapter/platform selection when it cannot be inferred;
- recipe parameters.

The command must support plan-only validation before side effects.

## 2. Declare actions

Create a strict action manifest. Start with generic actions already implemented by the harness. Add a namespaced project action only when an existing action or reusable recipe cannot express the capability efficiently.

Each declaration needs a concise description, strict schema, capabilities, finite result cases when applicable, and a runnable example.

## 3. Implement adapters

Implement exactly the declared actions. Return output, observations, artifacts, and an optional result case. Do not return graph destinations or final recipe status.

Reuse the project's real runtime interfaces: process commands for headless projects, CDP for browser clients, and the selected device bridge for native clients.

## 4. Add one smoke recipe

```json
{
  "$schema": "https://farmslot.io/schemas/recipe-v1.schema.json",
  "description": "Prove the project runtime is reachable.",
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

Use a parameterized recipe instead of adding near-duplicates. Add teardown only when the recipe mutates state.

### Command node helper paths

For hosted project CLI runs (`farmslot recipe run` via `@farmslot/recipe-cli`), `commandHelperPaths` preflights `command` node helper scripts before execution: a command node's helper path must be a static path relative to the target (static absolute regular file paths are also accepted); tokens ending in `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.sh`, or `.py` are preflighted as regular files. Standalone `@farmslot/recipe-runner` invocations without hosted resolution do not run this preflight unless the caller invokes `commandHelperPaths`.

- Write static relative paths (for example `scripts/check.sh`) instead of shell expansions such as `$(git rev-parse --show-toplevel)/scripts/check.sh` or `${REPO}/probe.js`.
- Do not pass git object specs ending in script extensions (for example `git show HEAD:packages/core/src/index.ts`); tokens ending in `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.sh`, or `.py` are checked as regular files relative to the target root.
- Pass target-root-relative paths rather than package-relative paths that assume a nested working directory.

## 5. Verify the contract

Validate:

1. manifest syntax and every example;
2. recipe schema and graph semantics;
3. plan-only resolution of the complete dependency DAG;
4. one real run against the selected runtime;
5. trace, resolution provenance, and artifact package;
6. the human-visible outcome, not only command exit status.

## 6. Publish discovery

Ensure an agent can reach working code with four commands:

```sh
farmslot recipe run --list --json
farmslot recipe run <closest-recipe> --describe --json
farmslot recipe actions <task-term> --json
farmslot recipe actions --action <exact-name> --json
```

Broad output must remain compact. Put full schemas and examples only in exact detail.

For field definitions and runtime guarantees, use [Recipe Protocol v1](recipe-protocol-v1.md) and [Recipe Runner Protocol](recipe-runner-protocol.md).
