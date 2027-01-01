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

Inside a Farmslot checkout use `packages/skills/scripts/local-eval-preflight.mjs`. The script has no dependencies and probes the real host: memory, Node, Git. Exit `0` is ready, `2` is blocked; fix every `BLOCKER` line before going on.

Then confirm the gateway and the slot you will use:

```bash
farmslot gateway status
farmslot slot check <slot-id>
```

If you run a model locally (MLX, LM Studio, Ollama), pass its resident size with `--local-model-gb`. It competes with worker slots for the same memory.

## 2. Single-Mac caps

The preflight plan reserves 6 GB for the OS and gateway and 7 GB per concurrent trial. The first-output judge runs on the trial's own slot, so the trial budget covers it. A 24 GB machine gets 2 concurrent trials; with an 8 GB local model it gets 1. A blocked host gets no `poolPatch`.

- Set the machine's pool `max_concurrent_runs` to the plan's `poolPatch` value. It caps automatic slot selection only; a pinned `slotId` ignores it.
- `eval.trial.start` dispatches immediately, so pacing direct starts is up to you: start at most `plan.maxConcurrentTrials` trials, then wait for one to reach a terminal state (`eval.trial.result.get`) before starting the next.

Run A and B one after another when memory is tight. Two half-starved trials produce timing noise, not a comparison.

## 3. Blind or warm

| Mode  | Use for                                                                                   | Scored | How                                                                                                  |
| ----- | ----------------------------------------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------- |
| Blind | Proof a fresh worker can reproduce from the diff, criteria and QA profile alone; A/B runs | Yes    | `eval.experiment.create` with `taskProfile: "proof"`, then `eval.trial.start`                        |
| Warm  | Iterating on recipes or the QA profile; reusing retained drafts from a prior QA run       | No     | `farmslot run create --project <p> --ticket <ref> --flow-type qa --qa-mode warm --prior-qa-run <id>` |

Pick blind when the answer must not lean on earlier proof. The worker's task inputs carry only the base and implementation snapshots, the criteria and the QA profile: no golden recipes, prior proof results or PR identity, a Git store without remotes or other history, no GitHub CLI, and no source-host credentials in its environment (the runner's own model login still reaches it). Workers run without a filesystem sandbox, so other checkouts and operator files on the machine stay readable; recorded GitHub attempts and changed inputs invalidate the trial, but nothing prevents those reads. Treat the result as yours to act on, not as certified isolation.

Pick warm while you are still fixing the recipe itself; switch to blind once it passes, so the final signal comes from a cold worker.

`dev` and `fix-bug` capsule trials run the same way, also without a filesystem sandbox; the preflight reports whether the machine has room for them as `profiles.devCapsule`.

## 4. Run a blind proof trial

Eval methods are RPC-only today. Create the experiment once per case. Proof admission requires the problem text in `objective`, the ordered criteria, and the GitHub repository holding both commits; the gateway reads them from GitHub, so push the branch first.

List the project's QA profiles and its default judge. Both come from `project.json` through the gateway:

```bash
farmslot rpc config.project '{"project":"<project>"}' | node -e '
  const { project } = JSON.parse(require("fs").readFileSync(0, "utf8"));
  for (const { id, title } of project.qa?.profiles ?? []) console.log("qaProfileId:", id, "-", title);
  console.log("default profile:", project.qa?.default_profile ?? "none");
  const { runner, model } = project.review ?? {};
  console.log("default judge:", runner ?? "codex", (runner && model) || "(runner default)");'
```

Pick the `id` whose title matches the case, for example a PR profile for a PR. You can omit `qaProfileId` only when the project has a default profile or exactly one profile.

```bash
farmslot rpc eval.experiment.create '{
  "project": "<project>",
  "source": {
    "kind": "git-ref",
    "ref": "<branch>",
    "repository": "<owner>/<repo>",
    "baseSha": "<base-sha>",
    "headSha": "<head-sha>"
  },
  "taskProfile": "proof",
  "objective": "<problem statement>",
  "acceptanceCriteria": ["<AC 1>", "<AC 2>"],
  "qaProfileId": "<qa-profile>"
}'
```

For a merged PR use `"source": { "kind": "merged-pr", "ref": "https://github.com/<owner>/<repo>/pull/<n>" }`. Keep the returned `experimentManifestPath`.

Start one trial per candidate. A distinct runner, model, harness profile or axis set is its own candidate:

```bash
farmslot rpc eval.trial.start '{
  "project": "<project>",
  "experimentManifestPath": "<path>",
  "label": "A: <model-a>",
  "axes": { "runner": { "name": "<runner-a>" }, "model": { "name": "<model-a>" } },
  "runner": "<runner-a>",
  "model": "<model-a>",
  "reviewRunner": "<judge-runner>",
  "reviewModel": "<judge-model>",
  "slotId": "<slot-id>"
}'
```

- **Slot:** `slotId` is optional and pins the trial to that slot. Omit it for automatic selection, which can pick a slot on another machine if the gateway has one.
- **Judge:** `reviewRunner` and `reviewModel` are optional. **Omit both and the project's default judge is used, which may be a metered hosted model such as `litellm/...`, even when the worker is local.** For a local-only run, set both to a local runner and model. Set them together: a runner alone can fall back to that runner's default model. To run without a judge, send `"review": false` and neither field.
- **Judging must be on:** the judge runs only when the project's `project.json` has `review.enabled: true`. The two fields do not turn it on, and `config.project` does not return the flag.
- **Same model as worker and judge:** the verdict is the model grading its own work. Treat it as a smoke signal and check the evidence yourself. For an A/B, use one judge for both sides, ideally a model that is neither A nor B.
- A judge you set is fixed when the trial starts; start a new trial to change it. The project default is read when judging begins, so a config edit during the trial can change it.

Repetitions of the same candidate need `"repeat": true` and a distinct, stable `"trialId"` each (`a-1`, `a-2`). Without a `trialId`, every repeated call creates a new trial.

`eval.trial.start` can take up to 60 s to answer; `farmslot rpc` already waits long enough. After a client timeout, re-send the identical params, including the same `trialId`; the gateway returns the recorded trial instead of creating another.

Model or runner A/B: trials in one experiment that differ only in `model`, `runner` or `harnessProfile`.

Library A/B: proof trials refuse `skillsRef`, `skillsSourceOverride` and `candidateTemplatePath`, because the QA profile and its execution template are fixed when the experiment is created. Create two experiments from the same source, objective and criteria that differ only in `qaProfileId`, each profile selecting one library version, then start the same candidate in each. `dev` and `fix-bug` trials take `skillsRef`, `skillsSourceOverride` or `candidateTemplatePath` per trial instead.

Change one variable per pair, or the result explains nothing.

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

Open the screenshots and other retained files. The `artifacts/...` paths in the package are relative to the run's retained bundle, and media may be missing from the task directory. Once sign-in is set up on the gateway, `/api/run-artifact` returns `401` to a request without a credential, such as a plain `curl`; do not paste a token into a URL. Export the bundle instead, since `farmslot rpc` signs in with your gateway profile:

```bash
out="$(mktemp -d)"
farmslot rpc run.bundle.export '{"runId":"<run-id>","outputPath":"'"$out"'/trial.farmrun"}' > "$out/export.json"
tar -xf "$out/trial.farmrun" -C "$out"
find "$out/tasks" -type f \( -name '*.png' -o -name '*.webp' -o -name '*.mp4' \)
```

The gateway writes `outputPath` on its own host, so run this on the gateway machine. The archive is zstd-compressed: macOS `tar` reads it, GNU `tar` needs `zstd` installed. Files land under `$out/tasks/<run-id>/` at the same `artifacts/...` paths, judge files included. Export only reads the run.

Compare A and B only on eligible trials of the same case: one experiment for a model A/B, sibling experiments for a library A/B. Report counts with repeats, for example `B 3/3 eligible pass vs A 1/3`, never a single-run win.

## 6. Extract library improvements

When B wins or a trial fails for a reason the library could have prevented:

1. Find the step where the worker lost time or proof (task transcript, recipe artifacts, judge findings).
2. Classify it: missing recipe action, weak QA profile instruction, unclear skill step, or a product bug. Only the first three are library changes.
3. Write the smallest change to the skill, recipe or QA profile in its owning repository, with the trial `runId` and verdict as evidence.
4. Prove it: rerun the same case with the change as the B side (a new QA profile experiment for proof, a new `skillsRef` for dev/fix-bug). Keep the old trial as the baseline.

## Hard Rules

- Never edit worker inputs, frozen packages or eval stores to make a trial pass.
- Never use `isolation: "exposed"` for a result you will share; exposed trials are excluded from scoring by design.
- Never run more trials at once than the preflight plan allows.
- Report receipts (`runId`, eligibility, verdict) rather than summaries of them.

## Output

Return the preflight summary, the experiment and trial IDs, each candidate's eligibility, verdict and metrics, and any library change proposed with its proving trial.
