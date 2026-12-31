---
title: Recipes and evidence
---

# Recipes and evidence

A recipe is a JSON file that proves a claim about your app. It names the claim, performs the actions a user would, and asserts the result. Farmslot runs it and keeps the evidence.

<img class="product-image" src="/img/demos/proof.png" alt="Two proven criteria, each with a before and an after capture" />

_Demo project with scripted agents. The audio player is a real change to an open-source app._

This page explains what counts as proof. [Write a recipe](../guides/write-a-recipe.md) is the hands-on guide, and [How a run works](./operating-loop.md) shows where the recipe fits.

## A complete example

This recipe proves that a contract test passes. The test script prints `contract test passed` only when it succeeds.

```json
{
  "$schema": "https://farmslot.io/schemas/recipe-v1.schema.json",
  "proofTargets": [{ "id": "AC-1", "claim": "The service contract test passes." }],
  "workflow": {
    "entry": "test",
    "nodes": {
      "test": {
        "action": "command",
        "cmd": "yarn test:contract",
        "intent": "Run the service contract test",
        "next": "check"
      },
      "check": {
        "action": "assert_output",
        "source": "test",
        "contains": "contract test passed",
        "proves": ["AC-1"],
        "intent": "Confirm the contract test reported success",
        "next": "done"
      },
      "done": { "action": "end", "status": "pass" }
    }
  }
}
```

Read it from the claim down.

- `proofTargets` lists what you want to prove. Each entry usually matches one acceptance criterion.
- The `test` node does the work. It proves nothing yet.
- The `check` node looks at the result. Its `proves` field ties the assertion to the claim.
- `intent` says what each step is for. Reviewers see it on the recording.

## What counts as proof

An assertion that ran and passed counts. These things do not count on their own.

- A command that exited without an error
- A screenshot or a video file
- A caption on the recording
- An agent's report

The recipe engine derives the verdict from what ran, and it includes retries and called recipes. The agent that wrote the recipe cannot edit that verdict.

Some claims depend on how something looks. The engine records the moment and leaves the claim open until somebody qualified judges the picture. That can be you or an independent reviewer session. You can inspect its judgment and reject it.

## Rules for each assertion

Most recipes need one of these four.

| Assertion       | It proves a claim when                                                                                   |
| --------------- | -------------------------------------------------------------------------------------------------------- |
| `assert_output` | The output of an earlier step matches, and that step observed something, such as a command or a UI query |
| `assert_file`   | The file holds the text in a `contains` value that is not empty                                          |
| `assert_json`   | The file is indexed at that exact path with the category `proof`                                         |
| `ui.wait_for`   | The screen reaches the expected state after the recipe did something                                     |

For `assert_file`, checking that a file exists is not enough. For `assert_json`, a plain string passed to `index_artifacts` leaves the category empty, so write the full entry. [JSON artifact proof](../guides/write-a-recipe.md#json-artifact-proof) has an example.

### When `ui.wait_for` counts

The screen might already show what you expect, and then the wait proves nothing about your change. So the engine asks for a step earlier in the run.

- A passing `ui.navigate` or input action makes a later `ui.wait_for` count. The input actions are `ui.press`, `ui.key_press`, `ui.set_input`, `ui.swipe`, `ui.drag`, and `ui.long_press`.
- To prove that something is absent on the first screen, first wait for something that screen always shows. An absence check later in the recipe then counts.
- That second case needs values the engine can read before the run. Leave the default, use a literal `expected`, or use `visible` and `hidden`. A value such as `{{params.state}}` works only after navigation or input.

Farmslot checks this before it runs anything. If no path through the recipe reaches the wait after one of these steps, planning refuses the recipe.

### Visual claims and state claims

If you leave out `proofMode`, a claim is visual when its assertion runs on the UI. It is also visual when the assertion reads the result of a UI step, such as `assert_output` on a UI query. If your task registers the claim as `state`, set `proofMode: "state"` in the recipe too. Planning refuses a mismatch. For a criterion that only a code review can settle, use `proofMode: "review"`.

`app.status` shows that the app is running, not that a feature works, so a run refuses a claim that rests on it alone. If the UI check you need cannot run, leave the claim unverified and say what blocked it. Do not switch it to `state` or to a test suite. Each claim in `acceptance-status.json`, except a `review` claim, also has an `evidenceClass`: `observed_behavior`, `controlled_probe`, `tests_only` or `unverified`. The engine derives it from the checks that ran, and the weakest one decides.

Each run saves the rule version it used as `proofInferenceVersion` in `recipe-invocation.json`. Farmslot always judges saved evidence by that version, so a later rule change does not alter an old result.

## Reuse recipes to save time and tokens

An agent that explores your app from scratch pays for each step in tokens. A recipe library keeps the working path. The next agent finds the recipe, calls it with new parameters, and adds only the assertion it needs. The recipe engine replays it without a model. Only a command that you put in the recipe can add one.

`farmslot recipe run --list` shows what your libraries offer, and [Recipe discovery](../reference/recipe-discovery.md) explains how to search them.

## Replay a run

The recording explains itself. The caption shows the current step, the last check that passed, and how far the run is. The text is the recipe's own `intent`.

<video class="product-image" src="/videos/demos/replay.mp4" aria-label="A recorded check of a two-speaker waveform, with a caption for each step" controls muted playsInline preload="metadata"></video>

Farmslot times every step while it records, so the timeline builds itself. Click a step or a claim to jump to that moment.

<img class="product-image" src="/img/demos/replay.png" alt="Evidence page with the recording beside a timeline of every step" />

_A real recipe run on a demo page of the open-source AudioLab app._

Open the same page for your own run:

```bash
farmslot recipe view <run-dir>
```

The page marks each recorded step on the video's scrubber. Click a mark or use Previous step and Next step to move
between steps; a subtitle names the running step and its result.

## What the evidence contains

| Part      | What it tells you                                          |
| --------- | ---------------------------------------------------------- |
| Trace     | Every step that ran, with its result                       |
| Recording | What the screen showed, where the project supports video   |
| Timeline  | Which part of the recording belongs to which claim         |
| Manifest  | Which files belong to the run, with their digests          |
| Verdicts  | Whether each claim passed, failed, or waits for a judgment |

The recording shows each step's intent on the screen. That overlay is on by default. Evidence without it is still valid.

A claim with no measured moment still appears, without a link into the video. Farmslot does not guess a time.

## From evidence to approval

The gateway freezes the evidence you approve and publishes that exact selection. If a file changes after your approval, publication refuses. A rerun creates a new attempt and keeps the old one.

## Read evidence from your own code

`readRecordedEvidencePackage(artifactDir)` in `@farmslot/adapter-sdk` reads and checks a saved package in Node. Stop if its `checks` failed. The [adapter SDK README](https://github.com/deeeed/farmslot/blob/main/packages/adapter-sdk/README.md) covers the review model, and the [evidence specification](https://github.com/deeeed/farmslot/blob/main/docs/reference/recorded-run-evidence.md) has the full contract.
