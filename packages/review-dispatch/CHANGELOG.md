# Changelog

## Unreleased

- Active-development baseline; add user-facing changes here before release or package publication.

## 0.28.3 - 2027-01-01

- Align workspace dependency ranges with the @farmslot/adapter-sdk@0.34.0, @farmslot/protocol@0.101.0 release cohort.

## 0.28.2 - 2026-12-29

- Align workspace dependency ranges with the @farmslot/adapter-sdk@0.33.0, @farmslot/protocol@0.100.0 release cohort.

## 0.28.1 - 2026-12-28

- Align workspace dependency ranges with the @farmslot/adapter-sdk@0.32.1, @farmslot/protocol@0.99.0 release cohort.

## 0.28.0 - 2026-12-27

- Move the fleet release view model into its own module, so a web app can load it with its dialog. The package exports are unchanged.
- Add shared Progress Home helpers: command bar intents and ticket detection, dispatch lanes, Idea stages, Lead Mode views, confirmed lead messages, the "Needs your call" queue and Fleet Health labels.
- Label a run that waits for a busy slot `Queued` in the native run progress model.
- Add one shared selection of a run's screenshots, videos and before/after pairs, gathered across the run's files and every recipe attempt, for both run pages.
- Added shared pickers for changing a chat's model and for continuing it on another runner
- Add `ChapterModelChoice`, which lets the shared pickers choose the model that titles a chat's chapters.
- `fleetSlotParkedWork` returns `null` for an unprobed slot instead of "Parked work unknown", so Fleet stays quiet until a parked snapshot count is reported.
- Native launch tests no longer name the removed `claude-acp` runner. No behavior change.
- A proven criterion reads "Proven in app" only when its proof observed the UI. Otherwise it reads "Proven by probe", "Proven by tests only" or "Unverified".
- Export `isComparisonReplayRun` from `@farmslot/review-dispatch` so PR QA runs with a pinned `startRef` are not misclassified as comparison replays, and avoid claiming retained findings in `runResultsSummary` when first artifact capture failed with an empty manifest.
- Replace `decisionAnswersInPlace` with `decisionScreen`: every decision names the screen that answers it, and no list answers one in place.
- Add `roadmapRequestRoute`: the roadmap view each action of a roadmap request opens; only Dismiss resolves the request.

## 0.27.2 - 2026-12-18

- Reconcile provisional `Run.liveSessionUsage` with finalized `RunnerSessionUsage` receipts in `runCostSummary` / `runCostSummaryForRun` without double-counting and with explicit unavailable states instead of `$0`.
- Enable custom folder launch targets when an execution node advertises `allowedRoots`, falling back to the primary allowed root when `homeDirectory` is omitted.
- fix(review-dispatch): allow `sameReviewAttemptReceipt` to deduplicate recorded review attempts when `diffPath` is omitted on oversized diffs while still matching `capturedAt`, `diffHash`, `headSha`, and session identity.
- Allocate verified warm review generation deltas in `runCostSummaryForRun` and expose `chainTotal` / `reviewChainCostView` so warm generations show `+$delta` and cumulative chain total instead of `1 lifetime cost unallocated`.

## 0.27.1 - 2026-12-08

- `fleetSlotParkedWork(slot)` returns `null` for disabled slots (`enabled: false` or `lifecycle: 'disabled'`) instead of `'Parked work unknown'` when `parkedWork` was intentionally not probed.
- Support neutral `Not run` badge presentation in `acceptanceClaimRows` (`unassessedAsNotRun`) for unassessed criteria on non-recipe follow-up runs while reserving red `✕ Not proven` for failed, missing, weak, or publish-gate-blocking criteria.

## 0.27.0 - 2026-12-07

- Propagate gateway `harnessProfile` metadata through `ReviewDispatchRunnerOption` and catalog merge helpers.
- Add shared `createSeededDispatchPicker` and `buildNativeRunProgressModel` / `nativeRunProgressQueryTarget` / `selectMatchingNativeTaskProgress` view-model helpers shared by Command Center and Companion.

## 0.26.4 - 2026-12-02

- Default omitted effort to `off` (and restrict effort choices to `off`) when a model's catalog `reasoningModes` declares `['off']`, preventing non-reasoning Pi models from inheriting `high` thinking.

## 0.26.3 - 2026-11-29

- Add Antigravity to the shared runner dispatch catalog and preserve server-declared model display labels in native runner catalogs.

## 0.26.2 - 2026-11-25

- `runChecklistProgressView` and `runChecklistProgressSummary` accept a task progress summary without steps, and label it with the gateway-named current step.

## 0.26.1 - 2026-11-23

- Pin the Recipe Runner 0.52.2 cohort.

## 0.26.0 - 2026-11-21

- Read verified review receipts from retained pipeline step results.

## 0.25.18 - 2026-11-21

- Pin the pending flow and recording timeline producer cohort.

## 0.25.17 - 2026-11-19

- Pin the structural inventory SDK cohort while retaining public protocol 0.91.0.

## 0.25.16 - 2026-11-19

- Claude reviews accept the CLI effort levels low, medium, high, xhigh, and max. A fresh review defaults to medium. A worker launch keeps an omitted Claude effort unset.
- Pin the qualified invocation-timing SDK cohort with exact package dependencies.

## 0.25.15 - 2026-11-19

- Pin the shared composed-evidence SDK dependency cohort for consistent viewer data.

## 0.25.14 - 2026-11-18

- Align published dependencies with @farmslot/adapter-sdk 0.28.7, @farmslot/protocol 0.90.0.

## 0.25.13 - 2026-11-18

- Group failed reviewer starts within their review round, retain the completed review's findings, and show fix acceptance as a fix rather than a new review. Keep real replays separate and use the worker context for fix duration.

## 0.25.12 - 2026-11-18

- Align exact internal dependencies with the protocol 0.88.0 release cohort consumed by mm-harness 0.96.33.
- Label person review-policy exceptions explicitly, including a checked empty finding set.
- An omitted PI effort is high for every selection and picker. Claude, Codex, and Cursor defaults stay as they are.

## 0.25.11 - 2026-11-17

- Align exact dependency pins with the JSON proof diagnostic release.

## 0.25.10 - 2026-11-17

- Align exact dependency pins with the implementation-isolated prepared-cache release.

## 0.25.9 - 2026-11-17

- Align exact dependency pins with the task-bound recipe evidence producer patch.

## 0.25.8 - 2026-11-16

- Use the installed protocol's PI effort default when a native host omits it, and show only supported defaults in pickers.

- Align exact dependencies with the prepared-source-witness patch cohort.
- Show the active recorded child checklist beneath its parent progress in Run Detail, keeping parent and child counts separate.
- Expose the current checklist attempt's first accepted signal time for acknowledgement display without treating launch time as acknowledgement.

## 0.25.7 - 2026-11-16

- Align exact package dependencies with the protocol 0.87.0 and adapter SDK 0.28.0 cohort.

## 0.25.6 - 2026-11-15

- Align exact package dependencies with the protocol 0.86.1, runner 0.46.19 and runtime 0.48.2 release cohort.

## 0.25.5 - 2026-11-15

- Align exact package dependencies with the protocol 0.86.0 and runtime 0.48.1 release cohort.

## 0.25.4 - 2026-11-15

- Align exact package dependencies with the protocol 0.85.0 and runtime 0.48.0 release cohort.

## 0.25.3 - 2026-11-14

- Align published dependencies with the protocol 0.84 and runtime 0.47 release cohort.

## 0.25.2 - 2026-11-13

- Park local commits and dirty work before slot resets, with scoped list/restore and a bounded fleet summary.
- Share fresh review-chain selection and validation across PR review clients.
- Show that accepting a result closes it without publishing in the shared decision view.
- Run activity, provenance, checklist, CI watch and recovered-review helpers accept `RunListRow` as well as `Run`, and give the same result from a served row as from the full run.
- Update shared adapter/runtime dependencies for unchanged-call plan reuse.

## 0.25.1 - 2026-11-12

- Preserve checklist step detail across structured and raw progress views with scoped disclosure choices.

## 0.25.0 - 2026-11-07

- Use registered native-agent effort choices in the shared launch picker.
- Align active-review round labels with verdict-only usage and keep pending or completed budget records out of failure explanations.

## 0.24.0 - 2026-11-06

- Preserve each review round's numeric usage receipt alongside its display label for family accounting.
- Prefetch review reports and per-round diffs in the shared content budget, and distinguish uncaptured artifacts from read failures.
- Stop checklist elapsed timers when their owning work ends, including held progress at a review gate.
- Verify that release review replaces saved slot eligibility with the current inspection before sending any release.
- Offer custom native directories only for targets in the native catalog.

## 0.23.0 - 2026-11-04

- Start native conversations from a prompt, a filtered workspace or custom directory on a catalogued machine, and shared harness/model/effort controls.
- A re-review with remaining findings replaces earlier findings from the same review at the same head, so publication gates and accepted-findings digests contain only the current result.
- Keep recovered copies of one saved result out of review rounds and group each review with its following fix.

## 0.22.0 - 2026-11-03

- `acceptanceClaimRows` takes the evidence model's `recording`: each row names its recording (a retained row keeps "Earlier proof"), and a row from a replaced recording reads "Evidence replaced" with nothing left to judge, instead of a pass or "Not proven". `acceptancePanelPresentation` reads "N criteria · evidence replaced" instead of tallying a replaced recording.
- `nativeWorkerTargetLive` says whether a worker conversation still takes input (not history, closed, released or recovering); `selectedNativeWorkerTarget` uses it.
- `FleetRefreshClient` gains `readFleet()`: fleet inspection reads the client's cached fleet instead of sending `fleet.status` through `request`, which now carries only release and cancel commands.
- `fleetSlotBranch`, `fleetBehindDefault` and `fleetBehindDefaultIfBehind` give fleet cards, the fleet table and the release review one branch pick and one behind-main label. The label is null when the distance is unknown, and the fleet variant is also null for a slot level with its default branch. `FleetRefreshViewModel.released` stays true once a release was sent, so a later inspection cannot hide it.
- Retained report videos become links to each client's authenticated player, replacing unusable embedded controls. Unavailable videos have an explicit label.
- Fleet release rows say when an ownerless slot's unpushed commits will be parked before the update, and a finished release shows where they were parked.
- Number recorded review rounds once in chronological order, including completed results with no start time, and keep each fix associated with its review.
- Model options carry an optional provider `group` and the `nodes` that list them. A runner with no saved visible set and no seed (Pi, OpenCode) shows its node catalog instead of only its default. `catalogForNativeRunners` takes the session's execution node and lists that node's models, grouped by provider.

## 0.21.2 - 2026-10-29

- The sign-out confirmation states how many unsaved edits on this device it deletes.
- Share fleet workspace rows, safe bulk release, discard confirmation and recovery progress between both operator apps.
- Share plain CI-watch check counts, failing names, next poll and timeout countdown between both clients.
- Show completed checklist durations and live current-step elapsed time in both operator apps.
- Share publication blocking while a review refresh is pending or failed.
- Share current-checklist counts, item labels and attempt identity for run progress in both clients.
- Show original and derived acceptance, source links, inherited proof, pending instructions and exclusions consistently in both clients.

## 0.21.1 - 2026-10-28

- Update open fleet recovery views when background observations finish, retaining connection and release guards.

## 0.21.0 - 2026-10-27

- Keep reversible criterion drafts across reload and submit their notes through the existing publication override and attestation calls.

- Keep saved fleet recovery rows visible while current inspection runs or fails, with release guarded until inspection succeeds.

## 0.20.0 - 2026-10-26

- Share fleet workspace rows, safe bulk release, discard confirmation and recovery progress between both operator apps.

## 0.19.0 - 2026-10-25

- Show original and derived acceptance, source links, inherited proof, pending instructions and exclusions consistently in both clients.

## 0.18.1 - 2026-10-24

- Count activity review rounds in the owning budget, excluding other maintenance runs and refunded attempts while retaining legacy gate fallback.

## 0.18.0 - 2026-10-23

- Add shared CI-watch card summary and countdown presentation.

## 0.17.0 - 2026-10-23

- Share completed checklist durations and live current-step elapsed time between both operator clients.

## 0.16.0 - 2026-10-23

- Share publication blocking during pending or failed review refreshes.

## 0.15.0 - 2026-10-23

- Show combined findings acceptance and evidence attestation with both scopes and one written reason in the shared publication gate.

## 0.14.0 - 2026-10-22

- Add shared current-checklist progress for run lists and detail.

## 0.13.0 - 2026-10-22

- Share native conversation targets, review and fix timelines, frozen finding locations, recovered review failures and gate refresh readback across both operator apps.

## 0.12.0 - 2026-10-22

- Share review history derivation and artifact loading across Command Center and Companion, including active rounds before a publication gate.

## 0.11.1 - 2026-10-22

- A passing review continuation settles its own earlier findings after evidence-only fixes, without requiring another review or changing the retained history.

## 0.11.0 - 2026-10-21

- Share run terminal actor selection and target identity between Command Center and Companion, including finished-run availability.

## 0.10.1 - 2026-10-21

- Publication blockers carry finding summaries and inline actions. WARM review choices inherit and lock the retained runner, model and effort, and refuse unavailable sessions.
- Publication blockers exclude evidence findings settled by a qualified person claim confirmation, while retaining code findings and the original review provenance.

## 0.10.0 - 2026-10-21

- Share the current run activity, worker/reviewer node, review round, attempt start time and visible step states between Command Center and Companion; ordinary review flows keep their actual review step as the running node.
- `publicationGateBlockers` lists what blocks publish at a gate that is not ready, one plain action each: `Skip this criterion…` for a criterion with a missing, weak or failed verdict, `Accept findings and publish…` for open review findings, `Give it another round` for spent review rounds; other readiness reasons are listed as worded. `untestableOverrideView` (the untestable override, now worded as skipping the criterion; the protocol action stays `mark-untestable`), `anotherReviewRoundView` and `anotherReviewRoundParams` (an idempotent `run.extendReviewBudget` request) give both clients the same copy and rules.

## 0.9.1 - 2026-10-21

- Gate requests keep a validated lineage in WARM when its session is unavailable, with its earlier model and effort, and explain that a fresh session will review only the changes.

## 0.9.0 - 2026-10-21

- Align with `@farmslot/protocol` 0.61.0, `@farmslot/adapter-sdk` 0.25.1.
- A lineage recorded before a PR is valid and names its run family; one recorded with a PR keeps its repository/PR (`reviewLineageKey`). The gate picker's `lineageOptions` preselect each row runner's most recent available lineage in WARM with its model and effort, once per lineage, and a row whose earlier lineage can't continue stays COLD with a `note` saying why; a person's COLD at the gate stays in its lineage, and a runner change reallocates lineages so no two rows share one (ADR-063 Amendment 5). `reviewLineagesForRun` also reads a gate row's attempts, so a row whose request was refused keeps its lineage. `gateReviewLineageOptions` reads those lineages from a ready gate, and `reviewFallbackLine` words why a review ran a delta-scoped COLD and the ranges it compared.
- `publicationGateView` offers accepting the open review findings (`acceptFindings`, with `findings`) while they block every other publish approval, and asks for the reason when `acceptingFindings` is set. `reviewFixInProgress(run)` and `reviewFindingEntries(reviews)`, the review entries the publication block counts, are exported.

## 0.8.0 - 2026-10-20

- `humanGateBlockingReason(run)` words a run's blocking review findings by its open human gate's actionable reason; with no findings it is empty. `publicationGateView` takes an optional `gate` and shows that reason as its status. The publish guard still uses `publicationReviewBlockingReason`.

## 0.7.0 - 2026-10-19

- Align with `@farmslot/protocol` 0.59.0 and `@farmslot/adapter-sdk` 0.24.0.

## 0.6.0 - 2026-10-19

- Align with `@farmslot/protocol` 0.58.0 and `@farmslot/adapter-sdk` 0.23.0.

## 0.5.0 - 2026-10-19

- Align with `@farmslot/adapter-sdk` 0.22.0.

## 0.4.0 - 2026-10-19

- `acceptanceClaimRows` reads a `review` claim (ADR-062 Amendment 18) as "Checked in review" when proven and "Awaiting code review" otherwise, never `missing`.
- Align with `@farmslot/protocol` 0.57.0 and `@farmslot/adapter-sdk` 0.21.0.

## 0.3.0 - 2026-10-19

- The needs-decision view model that Command Center and Companion share (ADR-065 Amendment 7): `resultDecisionView`, `pendingResultDecision`, `isResultDecision`, `evidenceOnlyDecisionIds` and `resultDecisionActionReady`. Refused prerequisites are titled by count. `runResultsSummary` says a held run waits for a decision and an accepted one was accepted, with its reason.
- `acceptancePanelPresentation` returns `defaultOpen` in place of `hasOpenCriteria`. While no criterion is assessed, the panel shows only its counts line and the criteria list opens on demand.
- Align with `@farmslot/protocol` 0.56.0 and `@farmslot/adapter-sdk` 0.20.0.

## 0.2.5 - 2026-10-18

- Align with `@farmslot/adapter-sdk` 0.18.5.

## 0.2.4 - 2026-10-18

- Align with `@farmslot/adapter-sdk` 0.18.4.

## 0.2.3 - 2026-10-18

- Align with `@farmslot/adapter-sdk` 0.18.3.

## 0.2.2 - 2026-10-18

- Align with `@farmslot/protocol` 0.55.0 and `@farmslot/adapter-sdk` 0.18.2.

## 0.2.1 - 2026-10-17

- Share the run results card summary, the acceptance tally, report link resolution, the web-link check and the artifact HTML policy, so Command Center and Companion show the same results for a run's retained output and open the same artifact from a report link. A review-workspace run shows no results card.
- Align with `@farmslot/adapter-sdk` 0.18.1 and `@farmslot/recipe-runner` 0.39.1 (network capture summaries redact credential-like path segments).

## 0.2.0 - 2026-10-17

- Make Send back to agent the gate's one primary action when offered, with recovery status and earlier-proof row details.
- Withhold publication approval while review findings or a fix remain unresolved, and show the shared review status until the fixed head passes review.
- Share the gateway no-code-review warning without disabling publication approval.
- Share declared gate criteria across client loading layouts.
- Share publication decision status, AC judgment rows and attestation availability across operator clients.
- Use gateway device-session expiry in clients instead of the temporary local sign-in lifetime.
- Document modelPickerState as the renderer API and remove the unused modelChoices method.
- Share model filtering and custom-model detection between the web and native execution pickers.
- Share compact checklist-progress presentation across operator views.
- Share client sign-in expiry and sign-out confirmation across operator apps.
- Resolve review mode once across explicit selections, recorded run/PR options and project defaults.
- Keep project review policy fields out of review selections while preserving configured defaults.
- Add shared review and dispatch selection state, capability defaults, strict validators and ordered request serialization for web, mobile, CLI and gateway consumers, preserving 20-row PR execution profiles and explicit saved defaults.
- Share AC row state and judgment controls across publication, preview and evidence views in both clients, with qualified pipeline verification for every visual AC.

## 0.1.1 - 2026-10-16

- Consume the recipe-runner 0.38.1 still-filename fix throughout the worker dependency set.
