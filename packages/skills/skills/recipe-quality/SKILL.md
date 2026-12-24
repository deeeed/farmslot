---
name: recipe-quality
description: Review validation recipes and evidence quality without project-specific assumptions
compatibility: Claude, Codex, Cursor, and Markdown skill runners with read access to recipe artifacts
metadata:
  package: '@farmslot/skills'
  outputs: recipe-quality findings or artifacts/recipe-quality.json when the runner supports artifacts
allowed-tools: Read Bash(rg:*) Bash(node:*) Bash(git:*)
---

# Recipe Quality

Review whether a recipe proves the claims it says it proves.

## Use When

- A PR, ticket, or investigation includes a proposed validation recipe
- Evidence exists but the proof strength is unclear
- A reviewer needs to know whether the recipe fakes state, skips important assertions, or relies on screenshots when state proof is stronger

## Review Checklist

1. Identify the source claims and acceptance criteria.
2. Map each recipe node to the claim it proves. When a run exists, cite the executed `trace.json` entry for each acceptance criterion: node id, action, and the observed value beside the criterion's words.
3. Check that setup, actions, assertions, and teardown are explicit.
4. Verify that evidence is produced by the real user or system path, not injected state.
5. Flag unresolved claims instead of stretching the recipe to cover them.
6. Recommend the smallest recipe delta that would make weak proof reviewable.

## Hard Rules

- Do not accept hidden UI or store mutation as proof of a user flow.
- Do not mark visual claims as proven without visual evidence or an explicit non-visual contract.
- Do not mark state claims as proven by screenshots alone when structured state proof is available.
- Report a criterion claimed as proven with no trace citation as a `major` finding. A `proofMode: "review"` criterion, and one reported as unverified with its blocker, need none.
- Report a proxy check as a `major` finding: `app.status` or another liveness read, or a presence-only field such as `hasTotals`, where the criterion names a value or a behavior.
- Report a silent fallback as a `major` finding: Jest or another suite, or a shell command, standing in for a live check that failed, or a claim switched to `proofMode: "state"` to pass. The honest result is an unverified claim with its real blocker.
- Read each claim's `evidenceClass` in `acceptance-status.json`. Only `observed_behavior` shows the behavior on the UI; `controlled_probe` is a scripted read, `tests_only` is a test run, and `unverified` proves nothing.
- Do not require Farmslot Gateway, Command Center, pool files, or slots for a first-pass quality review.

## Output

Return:

- verdict: `pass`, `warn`, or `fail`
- strongest covered claims
- weak or missing claims
- one trace citation per acceptance criterion, or `none`
- evidence gaps
- concrete recipe delta

When the task requires `artifacts/recipe-quality.json`, do not hand-author the full schema. Provide the compact fields to `farmslot-agent recipe-quality build` (or `buildRecipeQualityArtifact()` from `@farmslot/agent-runtime`) so the artifact passes the `@farmslot/protocol` validator.
