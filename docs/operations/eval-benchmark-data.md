# Read-only benchmark results

Set `FARMSLOT_EVAL_DATASET_ROOT` on the gateway to an operator-controlled dataset directory. The Eval Cockpit reads `trial-records/index.json` (`bench-trial-index/1`) and its `bench-trial/1` records. Index paths are relative to the dataset root. The RPC accepts no source paths. No trial, PR, or source file is changed. Refresh reads updated records; existing package eligibility is unchanged.

The landing groups task profile × model, keeping route and effort separate. Solved means `MATCHES-REF` or `ACCEPTABLE-ALT` versus the pre-review original. Mergeability is a separate judge assessment. Counts are trials, including repeats, with distinct-case counts shown. Unknown prices are not zero. Spending and turns include unscored attempts; infrastructure failures remain separate. Area and size are filters, not invented problem classifications.

An optional `reference-usage.json` supplies measured original-run usage:

```json
{
  "schema": "bench-reference-usage/1",
  "originals": [
    {
      "repo": "owner/repository",
      "head": "original-pre-review-head",
      "runId": "original-run-id",
      "model": "original-model",
      "scope": "initial worker through first review; excludes review and review-fix",
      "startedAt": "2026-01-01T00:00:00Z",
      "completedAt": "2026-01-01T01:00:00Z",
      "sourceSha256": "retained-source-sha256",
      "usage": {
        "costUsd": 10,
        "turns": 100,
        "inputTokens": 1000,
        "outputTokens": 500,
        "cacheReadTokens": 2000,
        "cacheWriteTokens": 0,
        "reasoningTokens": null,
        "wallMinutes": 60,
        "costNote": "Token-derived estimate, not an invoice."
      }
    }
  ]
}
```

Capture these values with the existing `@farmslot/slot-config` `runSessionUsage` timestamp-window reader and the original run's worker context. Exclude review/review-fix from the initial-output comparison, deduplicate resumed sessions, and retain the interval, transcript hash and accounting receipt. Do not substitute whole-run totals when the same session later did review fixes. The receipt matches the original's exact repository/head; duplicate matches are rejected. A missing receipt stays missing. A measured saving requires known, positive original cost and known candidate cost.

## Validation recipe

`scripts/runner-validation/eval-benchmark-read.recipe.json` reads the configured gateway through an explicit `FARMSLOT_GATEWAY_PROFILE`. It takes no mutation action. Optional `FARMSLOT_EVAL_PROOF_ITEM`, `FARMSLOT_EVAL_EXPECT_PRIMARY`, `FARMSLOT_EVAL_EXPECT_MERGED` and `FARMSLOT_EVAL_REQUIRE_ORIGINAL=1` bind the expected live claim. `FARMSLOT_EVAL_PROOF_OUTPUT` retains the JSON receipt. Run with the repository recipe runner and `scripts/runner-validation/acceptance-evidence.action-manifest.json`; browser rendering is checked separately in Command Center.

## Detailed comparison and export

Compare selects one or two trials for the same case and pinned reference. The detailed read joins the index to retained `refs/<item>-prereview.diff`, `workers/worker-<run-prefix>/diff-vs-base.patch`, worker metrics and the task's acceptance ledger. All paths stay within the configured dataset. Missing artifacts remain explicit; the view never substitutes merged output for an unavailable pre-review original.

Changed-line counts come from retained text patches, classified by test paths versus code and other files. Patch and ledger attribution requires an exact worker run ID. Diff-of-diffs additionally requires equal full 40-character base hashes. It yields between edit lengths, with a shared five-second request budget and a 1,024-edit limit per comparison; exceeding either limit leaves an explicit note and keeps the raw patches available. Selecting a file compares that file's patch on both sides. Ledger criteria remain separate from judge AC claims; findings retain cause, cited evidence and whether the original shared the issue. None of these reads creates a new grade or changes publication eligibility.

The workbench has six tabs: Scorecard, Diffs, Evidence, Files, Findings and Scope. Scorecard differences are against the baseline chosen above it, and are coloured only between trials that are `done`. Metered cost is what a provider reported charging; API-equivalent value is the same usage at list prices. The two are never merged. Evidence shows the archive's acceptance ledger as cards and states what the archive did not capture.

### Date order

Evals lists show the newest first; `evalSort=oldest` in the link turns them around. A `bench-trial/1` record holds no date of its own, so an archived trial takes the start of its run when this gateway lists that run. The others come last, in archive order, and the table says how many they are. On the live matrix, groups with a running trial stay first either way.

### Live trials

Compare on a trial, in the live matrix or on its case, picks up to three trials of one case that this gateway ran. `#evals?view=results&evalMode=live&compare=<run>,<run>` is the shareable link. Live comparisons use the same reads as run detail (`run.get`, the result package, recipe runs, the retained diff and the authenticated media route), so they need no dataset import and give a blind worker nothing new.

- The patch is the output after the fix rounds when there is one, else the frozen first output.
- Before and after captures form a pair only when they show the trial's own base and output commits.
- Diff-of-diffs needs the same full base hash on both sides, as in the archive.
- Runners count cache reads inside or beside their input tokens. Only the total with cached tokens included is compared.
- Tool errors are not recorded by live runs and stay `Not recorded`.

Export HTML downloads the selected comparison with every section, inline styles and snapshot hashes. It needs no running gateway or application after download and includes no scripts or external resources. The original usage interval and price-estimate note stay attached to the exported values.

The comparison recipe accepts `FARMSLOT_EVAL_COMPARE_EXPECT=verified|identity-unverified|base-unverified|budget|patch-missing`. Use a disposable, isolated dataset for negative cases. It checks missing-artifact file filtering and scope claims as well as the authenticated RPC and inert HTML export. Never alter the operator dataset for validation.
