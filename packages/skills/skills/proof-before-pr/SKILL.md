---
name: proof-before-pr
description: Prove a change before opening its pull request, from any repo and any agent session (t3code, Claude Code, Codex, Cursor), with no Farmslot Gateway, pool or slots. Use before opening or updating a PR, or when asked for proof, evidence or a validation summary.
compatibility: Claude, Codex, Cursor, t3code threads, and Markdown skill runners with shell access
metadata:
  package: '@farmslot/skills'
  adr: ADR-083
  outputs: a Recipe v1 run folder, a static evidence page and pr-proof.md
allowed-tools: Read Write Bash(farmslot recipe:*) Bash(git:*) Bash(gh pr:*)
---

# Proof Before PR

Three steps: prove, freeze, publish. Everything is a file in this checkout. No Gateway, account or project registration is needed, so do not start or look for one.

## Before You Start

- Run `farmslot --version`. If it is missing, tell the user and offer the install. It starts nothing:

  ```bash
  git clone --depth 1 https://github.com/deeeed/farmslot.git ~/farmslot-cli
  (cd ~/farmslot-cli && yarn install)
  ln -s ~/farmslot-cli/packages/cli/bin/farmslot.mjs ~/.local/bin/farmslot
  ```

- Keep evidence out of the branch: `echo .proof/ >> "$(git rev-parse --git-path info/exclude)"`.
- Commit the change, new files included. The evidence names the commit it ran on.

## Step 1: Prove

Write `.proof/proof.recipe.json`. Give each acceptance criterion one entry in `proofTargets`, in the words of the request, and one assertion node that `proves` it.

```json
{
  "$schema": "https://farmslot.io/schemas/recipe-v1.schema.json",
  "title": "Greet by name",
  "description": "Run the CLI with a name and read its output.",
  "proofTargets": [
    { "id": "AC-1", "claim": "greet prints the name it is given", "proofMode": "state" }
  ],
  "workflow": {
    "entry": "greet",
    "nodes": {
      "greet": {
        "action": "command",
        "cmd": "node greet.js Ada",
        "intent": "Greet Ada.",
        "next": "named"
      },
      "named": {
        "action": "assert_output",
        "source": "greet",
        "contains": "hello Ada",
        "proves": ["AC-1"],
        "intent": "The output names Ada.",
        "next": "done"
      },
      "done": { "action": "end", "status": "pass" }
    }
  }
}
```

```bash
farmslot recipe run .proof/proof.recipe.json --project-root . --artifacts-dir .proof/run-1
```

It exits 1 unless the recipe passes. On a failure, fix the product, commit, and run again with a new folder (`run-2`). `farmslot recipe view .proof/run-1` serves the run locally while you look.

Built-in actions: `command`, `wait`, `assert_output`, `assert_exit_code`, `assert_file`, `assert_json`, `state_read`, `switch`, `watch_logs`, `index_artifacts`.

For a still, have a `command` node take the screenshot during the run, with the project's own browser script or `capture-helper snapshot --window-id <id> --output "$RECIPE_ARTIFACTS_DIR/page-ac1.png"`. Then add it with an `index_artifacts` node: `"artifacts": ["page-ac1.png"]`. Pick a path that does not exist in the project: a project file with the same relative path wins over the new capture. To show the still under its criterion, add `"proves": ["AC-1"]` to the `index_artifacts` node. That files the still under the claim; it proves nothing, so the claim still needs its own assertion (`assert_output`, `assert_file` or `assert_json`) with `proves`. A claim with only an `index_artifacts` node is refused. Without `proves`, the still shows in the Story tab beside the step that took it.

## Step 2: Freeze

```bash
farmslot recipe bundle .proof/run-1 --ask "<the request, as the user wrote it>" --out .proof/evidence
```

The repository, base and head come from the run. `EVIDENCE_SOURCE_DIRTY` means you ran before committing, and `EVIDENCE_SOURCE_CHANGED` that the checkout changed since, perhaps by the recipe itself. Commit or undo the changes, then repeat step 1. Pass `--base <sha>` when the pull request targets another branch.

The folder holds `pr-proof.md`, the page at `bundles/<hash>/index.html` and its images under `blobs/`.

`--evidence off|stills|clips` sets the media for this pull request. `stills` is the default. `off` keeps the verdict table and includes no still or clip, so the folder holds `pr-proof.md` alone (give it an empty folder): use it when the screen showed anything private, or for a change with nothing to see. `clips` adds a short video per case when the run recorded the screen.

## Step 3: Publish

Read `pr-proof.md` first. If it says the run failed, or a criterion is not `proven`, go back to step 1, or tell the user what is unproven and let them decide.

```bash
(cat .proof/summary.md; echo; cat .proof/evidence/pr-proof.md) > .proof/body.md
git push -u origin HEAD
gh pr create --title "<title>" --body-file .proof/body.md
```

`summary.md` is your own description of the change. Push and open the pull request only when the user asked for one.

Reviewers get the page from a static host, or as a zip the user attaches to the pull request: `(cd .proof && zip -qr evidence.zip evidence)`. `gh` cannot attach files, so give the user the path.

After any new commit, repeat all three steps and replace the section. Old evidence does not cover a new head.

## Where You Are Running

- **t3code:** run the steps in the thread's own worktree. Create the pull request with `gh pr create` so t3code links it to the thread. Its Git actions button writes its own text, so if the user prefers the button, give them `pr-proof.md` to paste.
- **Claude Code, Codex, Cursor:** run the steps in the current checkout. If the sandbox blocks the push or `gh`, stop after step 2 and hand over `pr-proof.md`.

## Hard Rules

- Never edit the table in `pr-proof.md`, or a run folder. Change the product or the recipe and run again.
- An assertion must be able to fail. Check an observed result, not `echo ok` or a file you wrote to match.
- Do not weaken a claim to make it pass. Report it as unproven.
- Cite the trace for every criterion: the `trace.json` entry (node id and action) and the observed value that matches the criterion's words. A criterion with no such entry is unproven.
- Do not assert a proxy. `app.status` only shows that the app is running, and a run refuses a claim that rests on it alone. A field that merely exists, such as `hasTotals`, does not prove the total is right.
- Never swap a failed live check for Jest or another test suite, or switch the claim to `proofMode: "state"` to get past it. Leave the criterion unproven and give the real blocker. A passing suite is `tests_only` evidence, never observed behavior.
- Treat a proven criterion with no trace citation, a proxy check or a silent fallback as a `major` finding: fix it before publishing. A `proofMode: "review"` criterion, and one you report as unproven with its blocker, need no citation.
- Images are not scanned for secrets. Look at each one before you share the evidence.

## Output

Report the head commit, each criterion with its verdict, its `evidenceClass` from `acceptance-status.json` and the trace entry that proves it, the path of the evidence folder, and the pull request link if you opened one.
