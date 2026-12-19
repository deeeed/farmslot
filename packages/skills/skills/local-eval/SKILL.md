---
name: local-eval
description: Run targeted proof evals and model or library A/B checks on one Mac against your own branch or PR, without a multi-host farm
compatibility: Claude, Codex, Cursor, and Markdown skill runners with shell access to a machine running a Farmslot gateway
metadata:
  package: '@farmslot/skills'
  outputs: preflight report, trial receipts, A/B summary
allowed-tools: Read Bash(node:*) Bash(git:*) Bash(farmslot:*) Bash(yarn:*)
---

# Local Eval

Answer one question with the fewest trials: does this branch's proof hold, or does model/library B beat A on this case? One machine, one gateway, no fleet.

## Use When

- You want blind proof evidence for your own PR or branch before review
- You are comparing two models, runners, harness profiles, or skill/recipe library refs on the same case
- You have a single laptop (24 GB is the reference size) and no shared farm

Not for benchmark publication: a local row is a signal for you, not a certified result.

## 1. Preflight

```bash
node node_modules/@farmslot/skills/scripts/local-eval-preflight.mjs --pool <pool.json> [--local-model-gb <n>] [--json]
```

Inside a Farmslot checkout use `packages/skills/scripts/local-eval-preflight.mjs`. The script has no dependencies and probes the real host: memory, Node, Git, `sandbox-exec`. Exit `0` is ready, `2` is blocked; fix every `BLOCKER` line before going on.

Then confirm the gateway and the slot you will use:

```bash
farmslot gateway status
farmslot slot check <slot-id>
```

If you run a model locally (MLX, LM Studio, Ollama), pass its resident size with `--local-model-gb`. It competes with worker slots for the same memory.

## 2. Single-Mac caps

The preflight plan reserves 6 GB for the OS and gateway, 6 GB per worker slot and 2 GB for one judge review workspace. A 24 GB machine gets 2 worker slots and 1 review workspace; with an 8 GB local model it gets 1 slot.

Apply the plan's `poolPatch` to the machine's pool entry before dispatching anything:

- `max_concurrent_runs`: the plan's slot count. It caps automatic slot selection; a pinned `slotId` ignores it, so do not pin more trials than the cap.
- `review_workspaces.max_concurrent`: the plan's review count. Judges run here, outside worker slots.
- Suite cap for A/B batches: `farmslot rpc eval.suite.cap.update '{"capGroupId":"<group>","cap":<suiteCap>}'`, then pass the same `capGroupId` on every `eval.trial.start`.

Swap between A and B sequentially when memory is tight. Two half-starved trials produce timing noise, not a comparison.

## 3. Blind or warm

| Mode  | Use for                                                                                   | Scored | How                                                                     |
| ----- | ----------------------------------------------------------------------------------------- | ------ | ----------------------------------------------------------------------- |
| Blind | Proof a fresh worker can reproduce from the diff, criteria and QA profile alone; A/B runs | Yes    | `eval.experiment.create` with `taskProfile: "proof"`, then trial start  |
| Warm  | Iterating on recipes or the QA profile; reusing retained drafts from a prior QA run       | No     | `farmslot run create --flow-type qa --qa-mode warm --prior-qa-run <id>` |

Pick blind when the answer must not lean on earlier proof: the worker gets an isolated Git store holding only the base and implementation snapshots, no GitHub CLI, no credentials, and no golden recipes. Pick warm while you are still fixing the recipe itself; switch to blind once it passes, so the final signal comes from a cold worker.

Proof trials do not need `sandbox-exec`. `dev` and `fix-bug` capsule trials do; the preflight reports that as `profiles.devCapsule`.

## 4. Run a blind proof trial

Eval methods are RPC-only today. Create the experiment once per case:

```bash
farmslot rpc eval.experiment.create '{
  "project": "<project>",
  "source": { "kind": "git-ref", "ref": "<branch>", "baseSha": "<base-sha>", "headSha": "<head-sha>" },
  "taskProfile": "proof",
  "acceptanceCriteria": ["<AC 1>", "<AC 2>"],
  "qaProfileId": "<qa-profile>"
}'
```

Use `{ "kind": "merged-pr", "ref": "<owner/repo#n>" }` for a merged PR. Keep the returned `experimentManifestPath`.

Start one trial per candidate. Each distinct axis set is its own candidate; `repeat: true` adds a repetition of the same one:

```bash
farmslot rpc eval.trial.start '{
  "project": "<project>",
  "experimentManifestPath": "<path>",
  "label": "A: <model-a>",
  "axes": { "model": { "name": "<model-a>" } },
  "model": "<model-a>",
  "capGroupId": "<group>"
}'
```

For a library A/B, keep model and runner fixed and vary `skillsRef` (or `skillsSourceOverride` for a local checkout) and the matching `axes.harness`/`axes.baseRecipe` reference. Change one axis per pair or the result explains nothing.

`eval.trial.start` can take up to 60 s to answer; `farmslot rpc` already waits long enough. Do not retry on a client timeout: re-send the same params and the gateway returns the recorded trial.

Run the project's own eval harness locally only when it exposes a documented command; never invent one. Its output is a diagnostic, not a trial receipt.

## 5. Read receipts and grades

```bash
farmslot rpc eval.trial.result.get '{"runId":"<run-id>"}'
```

Read, in this order:

1. `comparisonEligibility.status`: only `eligible` counts. `invalid` or `contaminated` carries a `reason`; fix the cause and start a new trial, never relabel.
2. `candidatePackage.status` and `proofOutputSha256`: the frozen first output. A later retry cannot replace it.
3. The judge verdict and findings in the `review` step outputs of `run.steps`, with retained artifacts in `candidatePackage.reviewEvidence` and worker claims in `candidatePackage.outcomeClaims`. `run.metrics.outcome: "unjudged"` means review was off; it counts as neither pass nor fail.
4. `candidatePackage.metrics`: worker duration, turns, tokens, cost estimate. Unknown cost stays unknown, never zero.
5. `missingData`: evidence the worker did not produce. Missing is a result, not a gap to fill by hand.

Compare A and B only on eligible trials of the same experiment. Report counts with repeats, for example `B 3/3 eligible pass vs A 1/3`, never a single-run win.

## 6. Extract library improvements

When B wins or a trial fails for a reason the library could have prevented:

1. Find the step where the worker lost time or proof (task transcript, recipe artifacts, judge findings).
2. Classify it: missing recipe action, weak QA profile instruction, unclear skill step, or a product bug. Only the first three are library changes.
3. Write the smallest change to the skill, recipe or QA profile in its owning repository, with the trial `runId` and verdict as evidence.
4. Prove it: rerun the same experiment with the changed `skillsRef` as a new candidate. Keep the old trial as the baseline.

## Hard Rules

- Never edit worker inputs, frozen packages or eval stores to make a trial pass.
- Never use `isolation: "exposed"` for a result you will share; exposed trials are excluded from scoring by design.
- Never exceed the preflight plan by pinning slots.
- Report receipts (`runId`, eligibility, verdict) rather than summaries of them.

## Output

Return the preflight summary, the experiment and trial IDs, each candidate's eligibility, verdict and metrics, and any library change proposed with its proving trial.
