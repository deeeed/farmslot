---
title: Recipes
description: Describe a flow in your app and what it must prove, then run it for evidence.
---

# Recipes

A recipe is a JSON graph of steps. It runs a flow in your app and checks the result.

## Smallest example

```json
{
  "$schema": "https://farmslot.io/schemas/recipe-v1.schema.json",
  "description": "Prove that the service is healthy.",
  "workflow": {
    "entry": "status",
    "nodes": {
      "status": {
        "action": "command",
        "cmd": "curl --fail http://127.0.0.1:3000/health",
        "intent": "Confirm the local service is healthy.",
        "next": "done"
      },
      "done": { "action": "end", "status": "pass" }
    }
  }
}
```

- `paramsSchema` lets one recipe cover many cases.
- `proofTargets` names the claims it must prove.
- A step can `call` another recipe.

## Who writes, who reads

An agent or a person writes the recipe. A runner executes it and decides the verdict, so the author cannot mark a claim as proven.

## Run it in your app

The recipe says what to do. The runner knows how to do it in your app.

- **Your project** publishes an action manifest. It lists every action, its parameters and its possible results.
- **An adapter** performs each action in the app.
- **The runner** checks the whole recipe before it starts, runs it, and saves the trace, recording and verdicts.

Ask a runner what it can do, then see one recipe in detail.

```bash
farmslot recipe run --list --adapter <adapter> --json
farmslot recipe run <recipe> --describe --adapter <adapter> --json
```

Build an [adapter](../reference/adapter-sdk.md) when Farmslot does not support your kind of app yet.

## Full specs

- [Recipe Protocol](../reference/recipe-protocol-v1.md) covers the recipe file.
- [Recipe runner protocol](../reference/recipe-runner-protocol.md) covers the run and its evidence.

New to recipes? [Write your first one](../guides/write-a-recipe.md).
