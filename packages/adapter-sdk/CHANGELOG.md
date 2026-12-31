# Changelog

All notable changes to `@farmslot/adapter-sdk` are tracked here.

## Unreleased

- Active-development baseline; add user-facing changes here before release or package publication.

## 0.34.0 - 2027-01-01

- `createMacosAppAdapter` wraps a native Mac app as a project runtime, with its window as the recording target.
- `runEvidenceView` lists the steps each measured recording shows in `videos[].steps`, with where to seek. A step that started before the footage or spans two recordings is included.
- `EvidenceReviewModel.screenshotCaption()` titles a screenshot from its manifest `hud`, or from a generated filename when there is none. The run evidence view carries the caption and drops `agent-previews/*.webp` copies of listed screenshots.

## 0.33.0 - 2026-12-29

- A provider can set `recording.unsupportedReason` when its assigned target has no video recorder, such as a physical iOS device. The engine passes it to the runner: UI recipes run without video, and an explicit full-run request fails with that reason.

## 0.32.1 - 2026-12-28

- Align workspace dependency ranges with the @farmslot/protocol@0.99.0, @farmslot/recipe-runner@0.53.1 release cohort.

## 0.32.0 - 2026-12-27

- Add `buildEvidenceReviewBundle` to the evidence entry: one finished run as a portable, scrubbed bundle (ADR-082).
- Add `evidenceClipWindow`, `confineEvidenceClipTime`, `evidenceClipPlayFromSec`, `evidenceClaimHeading` and `evidenceInlineClipForRow` to the evidence entry so both review clients confine inline AC sub-clip playback the same way and stop repeating the AC id in card headings.
- Fixed a crash of the evidence review model on a valid recipe package that recorded no claims.
- Evidence captions name each claim's evidence class.
- Open saved evidence packages under the proof rule recorded in their invocation, so an older `ui.wait_for` recording is never refused by a newer rule.
- Show a criterion's own stills, and images its run manifest links to it, as that criterion's proof (`row.proof`, `captureLinks`) instead of leaving them Unassigned.
- Add `evidenceRowLayout` and `evidenceFallbackMedia`, so every client lays out a pair, a single proof or a compact row by the same rules.

## 0.31.9 - 2026-12-18

- Align workspace dependency ranges with the @farmslot/protocol@0.97.0, @farmslot/recipe-runner@0.52.12 release cohort.

## 0.31.8 - 2026-12-08

- Deduplicate missing-artifact validation errors across server `readErrors` and client `validateRecordedEvidencePackage` in `createEvidenceReviewModel`, render a calm `Not run` (`info` tone) package status for non-recipe follow-up runs without a recipe execution, and allow all-inherited schema-2 ledgers without a local execution package.

## 0.31.7 - 2026-12-07

- Align workspace dependency range with `@farmslot/protocol@^0.94.0` and `@farmslot/recipe-runner@^0.52.10`.

## 0.31.6 - 2026-12-02

- Resolve `EvidenceReviewModel.claimFocusPath(id)` to a criterion's playable measured clip video before falling back to its first evidence file so timed video proofs stay directly focusable even when no publication screenshot is selected.
- Document that a readiness fix's thrown error reaches `doctor --fix` output only through its `publicMessage` string.

## 0.31.5 - 2026-11-30

- Depend on `@farmslot/protocol` 0.92.6 and `@farmslot/recipe-runner` 0.52.8, so consumers resolve one copy of each.

## 0.31.4 - 2026-11-25

- Uses recipe-runner 0.52.5: `ui.wait_for` on a busy page ends with its own timeout instead of a raw CDP timeout.

## 0.31.3 - 2026-11-25

- Republished in the 25 Nov cohort release with the other @farmslot packages, so an install resolves one copy of each.

## 0.31.2 - 2026-11-23

- Pin the Recipe Runner 0.52.2 cohort.

## 0.31.1 - 2026-11-21

- Pin the Protocol 0.92.0 producer cohort.

## 0.31.0 - 2026-11-21

- Expose the verified recording timeline digest for evidence viewer index reuse.

## 0.30.1 - 2026-11-19

- Pin the structural inventory SDK cohort while retaining public protocol 0.91.0.

## 0.30.0 - 2026-11-19

- Expose qualified invocation timing through the shared evidence view, including unassigned costs and timing-sensitive snapshot equality.

## 0.29.0 - 2026-11-19

- Project composed-flow evidence through the existing shared view with execution-qualified bindings, nullable progress and snapshot equality; retain legacy chronological evidence.

## 0.28.7 - 2026-11-18

- Align published dependencies with @farmslot/protocol 0.90.0, @farmslot/recipe-runner 0.48.0.

## 0.28.6 - 2026-11-18

- Update the exact dependency cohort for prepared recipe trees and overall progress.

## 0.28.5 - 2026-11-18

- Align exact internal dependencies with the protocol 0.88.0 release cohort consumed by mm-harness 0.96.33.

## 0.28.4 - 2026-11-17

- Align exact dependency pins with the JSON proof diagnostic release.

## 0.28.3 - 2026-11-17

- Align exact dependency pins with the implementation-isolated prepared-cache release.

## 0.28.2 - 2026-11-17

- Align exact dependency pins with the task-bound recipe evidence producer patch.

## 0.28.1 - 2026-11-16

- Let adapters declare fingerprint inputs so prepared recipe executions can revalidate source without repeated Git processes.

## 0.28.0 - 2026-11-16

- Allow issue-buffer adapters to complete diagnostics asynchronously while preserving synchronous adapters.

## 0.27.10 - 2026-11-15

- Align exact package dependencies with the protocol 0.86.1, runner 0.46.19 and runtime 0.48.2 release cohort.

## 0.27.9 - 2026-11-15

- The default recipe engine records its runner identity from its sources when it runs as the JavaScript a prebuilt CLI snapshot built beside them, as a checkout of the same revision does.
- Align exact package dependencies with the protocol 0.86.0 and runtime 0.48.1 release cohort.

## 0.27.8 - 2026-11-15

- Align exact package dependencies with the protocol 0.85.0 and runtime 0.48.0 release cohort.

## 0.27.7 - 2026-11-14

- Align published dependencies with the protocol 0.84 and runtime 0.47 release cohort.

## 0.27.6 - 2026-11-13

- Let `prepareRuntime` return `Promise<void | boolean>`; only explicit `false` preserves the current plan, and existing `void` results still require replanning.

## 0.27.5 - 2026-11-13

- `RecipeRunnerOptions.plannedActions` names the actions a command's plan runs (a `call` names its one action), so a host can bundle and bind only those.

## 0.27.4 - 2026-11-13

- Republish against recipe-runner 0.46.14 so consumers load one copy of it, with blind Mobile CDP broker sockets routed into the trial directory.

## 0.27.3 - 2026-11-12

- Republish against recipe-runner 0.46.13 so consumers load one copy of it, with the faster `status` on checkouts that hold many stale operation records.

## 0.27.2 - 2026-11-10

- Republish against recipe-runner 0.46.12 so consumers load one copy of it, with the fixed-element visibility fix.

## 0.27.1 - 2026-11-09

- Align protocol 0.83.1 and its matching dependency set so legacy path tools keep JSON output clean with one protocol instance.

## 0.27.0 - 2026-11-09

- `runEvidenceView(model, run?)` (evidence entry) projects the shared review model into the plain-JSON run evidence view-model: criteria in run order with verdict, clip cue, files and before/after pair, steps with marker cues, and step groups.

## 0.26.6 - 2026-11-09

- Republish against protocol 0.83.0 and the matching worker package set so consumers load one copy of each Farmslot dependency.

## 0.26.5 - 2026-11-09

- Republish against protocol 0.82.3 and the matching runtime package set so consumers load one copy of each Farmslot package.

## 0.26.4 - 2026-11-08

- Republish against protocol 0.82.2 and the current package set, so consumers load one copy of each Farmslot package.

## 0.26.3 - 2026-11-04

- Align published dependencies with the native delegation and recording-tail release cohort.

## 0.26.2 - 2026-11-03

- Expose untimed recording availability and same-attempt inspection screenshots separately from measured timelines and AC proof bindings.
- Recorded-evidence frame stepping skips repeated presentation times so Previous Frame continues through recordings with duplicate timestamps.

## 0.26.1 - 2026-11-02

- Align `@farmslot/recipe-runner` 0.46.4.

## 0.26.0 - 2026-11-02

- `evidenceReviewToc` lists a recording's criteria with the moment it reaches each one (video order, unrecorded criteria last, or the run's own order), and `adjacentEvidenceReviewClaim` steps through it. `proofStepGroups` moves here from Command Center, so both clients' evidence reviews read one table of contents.
- The evidence review model names the recording AC verdicts come from (`recording`: "Recording 15:26", the run directory's UTC stamp in local time). When the worker re-recorded after the gate package was taken, that package reads `Replaced` ("Evidence replaced by recording 16:27", with any other issues and the refresh action kept), not `Invalid`, and `currentOccurrences` (panel-level evidence details) is empty; the package's own steps stay with its rows and clips. Validity is unchanged: the mismatch still refuses measured proof.
- Align `@farmslot/recipe-runner` 0.46.3 (plan-time refusal of a visual or mixed claim only shell output proves), so the engine the SDK creates plans with it, and `@farmslot/protocol` 0.74.10.

## 0.25.2 - 2026-10-29

- Align protocol 0.74.0 and recorder runtime 0.46.2 for registry-installed providers.

## 0.25.1 - 2026-10-21

- Align with `@farmslot/protocol` 0.61.0, `@farmslot/recipe-runner` 0.46.1.

## 0.25.0 - 2026-10-20

- The evidence review model's gate snapshot takes its next action and requirements from the gate's actionable reasons (`gateWaitReason`, `gateDisplayReasons`), so it no longer recommends a fix the gate does not offer.

## 0.24.0 - 2026-10-19

- Align with `@farmslot/protocol` 0.59.0 and `@farmslot/recipe-runner` 0.45.0.

## 0.23.0 - 2026-10-19

- Align with `@farmslot/protocol` 0.58.0 and `@farmslot/recipe-runner` 0.44.0.

## 0.22.0 - 2026-10-19

- The `RecipeCatalog.resolveActionManifest` contract says a selected task manifest comes first in the merged catalog, instead of replacing it.

## 0.21.0 - 2026-10-19

- Align with `@farmslot/protocol` 0.57.0 and `@farmslot/recipe-runner` 0.42.0.

## 0.20.0 - 2026-10-19

- Align with `@farmslot/protocol` 0.56.0 and `@farmslot/recipe-runner` 0.41.0.

## 0.19.0 - 2026-10-19

- Align with `@farmslot/recipe-runner` 0.40.0.
- `EvidenceReviewModel.claimHasDetails(id, offers)` says whether a criterion row has anything behind its More toggle, and `claimFocusPath(id)` names the file its Review evidence opens: none while the run's evidence is pending, since nothing is retained yet. Command Center and Companion use both, so neither shows a More or Review evidence that opens nothing. The offers type is `EvidenceReviewClaimOffers`.
- `runEvidencePending(run)` is true while a run is still working and has retained nothing. Given `evidencePending`, the review model shows the worker's verdicts as reported and doesn't flag the not-yet-retained package as invalid. The gateway uses the same rule for run-scoped evidence reads.

## 0.18.5 - 2026-10-18

- Align with `@farmslot/recipe-runner` 0.39.5, whose capture-helper recorder waits for the host's capture slot instead of failing on `capture_busy`.

## 0.18.4 - 2026-10-18

- Align with `@farmslot/recipe-runner` 0.39.4, whose runner waits for a restarted recording segment before each proof node.

## 0.18.3 - 2026-10-18

- Align with `@farmslot/recipe-runner` 0.39.3, whose full-run recording starts before the first proof node.

## 0.18.2 - 2026-10-18

- Align with `@farmslot/protocol` 0.55.0 and `@farmslot/recipe-runner` 0.39.2.

## 0.18.1 - 2026-10-17

- Align with `@farmslot/recipe-runner` 0.39.1, whose network capture summaries redact credential-like path segments.

## 0.18.0 - 2026-10-17

- Present retained repair criteria from their original execution, media and receipts, marked as earlier proof.

## 0.17.1 - 2026-10-16

- Align the worker dependency set with parent acceptance inheritance and Protocol 0.53.0.

## 0.17.0 - 2026-10-16

- Show independent pipeline visual verification for every visual AC in shared acceptance views, without person-only configuration.

## 0.16.2 - 2026-10-16

- Align the worker dependency set with Protocol 0.51.0.

## 0.16.1 - 2026-10-16

- Consume the recipe-runner 0.38.1 still-filename fix throughout the worker dependency set.

## 0.16.0 - 2026-10-16

- Share recorded pre-validation and one-tap visual judgment requests across operator clients.

## 0.15.2 - 2026-10-16

- Share the selected proof and raw-artifact display across review clients while preserving the full evidence inventory and recorded verdicts.
- Align the worker dependency set with Protocol 0.49.0 person-device sessions.

## 0.15.1 - 2026-10-15

- Group recorded timeline markers by their existing AC bindings and setup/teardown, sharing range selection and failure summaries across review clients.
- Use the operator-wait runtime and protocol dependency set.
- Open an available retained report with a stale-review warning while keeping report-byte integrity and evidence admission checks.

## 0.15.0 - 2026-10-15

- Replace `PlatformAdapter` with `ProjectRuntime` and `AdapterActions` with `ActionCatalog`.

## 0.14.2 - 2026-10-15

- Align the published dependency set with protocol 0.47.0 initial resource proof modes.

## 0.14.1 - 2026-10-15

- Keep pending visual criteria visible while recorded evidence is loading or unavailable.

## 0.14.0 - 2026-10-15

- Group evidence by registered criterion with explicit Before/After selections, independent video moments, filters and shared normalized zoom.
- Show assertion and visual-review provenance in the shared evidence model and publication text.

## 0.13.3 - 2026-10-15

- Use the coordinated window screenshot engine dependency closure.

## 0.13.2 - 2026-10-15

- Align the installed worker dependency closure with protocol 0.44.0 and provenance-bound branch maintenance.

## 0.13.1 - 2026-10-14

- Align public dependencies with protocol 0.43.1 and its optional HUD conformance guard.

## 0.13.0 - 2026-10-14

- **BREAKING:** Declare app-built-in bridges explicitly and validate overlay requirements without adding installer stubs. Typed consumers must narrow the harness kind before using overlay install/cleanup leaves.

## 0.12.1 - 2026-10-14

- Align runtime dependencies with recipe-runner 0.34.1 so installed adapters and recipe hosts use one engine version.
- Caption retained schema-1 task verdicts as display only and reject them as current run evidence without a selected engine package.

## 0.12.0 - 2026-10-14

- Project verified visual judgments in the shared evidence review model.

## 0.11.0 - 2026-10-14

- Classify retained evidence with the gateway run contract version so newer invalid packages cannot appear as Legacy.
- Show verified untestable overrides with the original engine verdict through the shared evidence review model.

## 0.10.0 - 2026-10-13

- Display rejected task-ledger package inputs without crashing or granting measured proof.
- Group retained evidence diagnostics into package status rows and open digest-verified reports independently of recipe proof errors.
- Share claim/step evidence selection, captions, source clips/stills and verified playback ranges across review clients (ADR-062).

## 0.9.1 - 2026-10-12

- Update shared runtime dependencies for bounded recipe log observations.

## 0.9.0 - 2026-10-12

- Expose one retained evidence-package reader for CLI and gateway validation, with contained file reads, actual byte digests and read diagnostics.

- Expose optional device-recorder readiness to shared project doctor commands.
- **BREAKING:** Move the default recipe engine factory into the public SDK; providers inherit recording, automatic claims and shared validation. Recorder results return original segments; the separate framed recorder contract is removed (ADR-062).

## 0.8.6 - 2026-10-11

- Align published runtime dependencies with recipe-runner 0.29.0 for shared cancellation and execution.

## 0.8.5 - 2026-10-11

- Align Farmslot runtime dependencies with protocol 0.37.0 and recipe-runner 0.28.5 so consumers resolve one copy of each package.

## 0.8.4 - 2026-10-10

- Publish with protocol 0.36.0 and recipe-runner 0.28.4 so consumers share one dependency copy. No code change.

## 0.8.3 - 2026-10-10

- `HealBoundViolation.retryable` (optional): an infra failure a caller may rerun as is. recipe-cli emits it as the violation's `retryable`.
- Publish with protocol 0.35.2 and recipe-runner 0.28.3 so consumers share one protocol and one recipe-runner copy.

## 0.8.2 - 2026-10-09

- Publish with protocol 0.35.1 and recipe-runner 0.28.2 so consumers share one protocol and one recipe-runner copy. No code change.

## 0.8.1 - 2026-10-09

- Publish with protocol 0.35.0 and recipe-runner 0.28.1 so consumers share one recipe-runner copy. No code change.

## 0.8.0 - 2026-10-09

- Add `adapterDetectFromSpec(spec)` and `AdapterDetectSpec`: the `AdapterDetect` predicates a recipe library's `detect` declaration describes. `remote` matches when the origin URL contains any entry; `files` matches when every path exists (a trailing `/` requires a directory) and package.json lists every `packageDependencies` entry. A path (package.json included) counts only when its real path stays inside the checkout, so a symlink out of it matches nothing.
- `PlatformAdapter.detect` documents the host rule recipe-cli now applies: any remote match beats any file match, an adapter beats one it extends, and more than one match left is ambiguous (it was registration order).
- Publish with protocol 0.35.0 and recipe-runner 0.28.0.

## 0.7.2 - 2026-10-09

- Publish with protocol 0.34.0 and recipe-runner 0.27.1 so consumers share one recipe-runner copy. No code change.

## 0.7.1 - 2026-10-08

- Publish with protocol 0.34.0 and recipe-runner 0.27.0 so consumers share one recipe-runner copy. No code change.

## 0.7.0 - 2026-10-08

- **BREAKING:** remove `devServer.portFlags`. `--watcher-port` is the one option that gives `run` and `call` the dev-server port; a platform names its port environment with `devServer.portEnv`.
- **BREAKING (implementers only):** `CommandEventStream` gains `stage(name, { index, total })`, a setup stage with `progress({ waitingFor, message, percent, current, total, unit, screen })`, `done(detail)` and `failed(detail)`. A platform calls it from `launch` to say what it is waiting for; the host prints it with the elapsed time and notes when nothing has changed for a while. It never fails the command. Another `CommandEventStream` implementation adds `stage: noopStage`. Also exports `StageHandle` and `StageProgress`.
- `AdapterReadiness.fixes[].apply` may return a promise; `doctor --fix` awaits it, so a long fix that works asynchronously keeps the stage heartbeat going. Synchronous fixes work as before.
- **BREAKING:** Add the optional `PlatformAdapter.readiness` member (`AdapterReadiness`): what `doctor`, `status` and `prepare` ask a platform: `checks`, `liveChecks`, `environment`, `lines`, `orphanDevServers`, `captureProviders`, `fixes`, `runtimeBlock`, `pinnedFlags`, `statusRuntime`, `readyIndicator` (the `doctor --print-ready` stdout), `devices` (`AdapterDevices`: one view, one live probe, their rendering) and `prepare` (`AdapterPrepare`: `clearMetro`, `devicePlatform`, `ambiguousTarget`). Also exports `AdapterDevice`, `AdapterDeviceView`, `AdapterDeviceLiveView`, `AdapterPaint` and `AdapterPinnedFlags`.
  - Breaking for host types only: a host type that extends `PlatformAdapter` and declares its own `readiness` member no longer compiles unless that member extends `AdapterReadiness`. Migrate by typing it as `AdapterReadiness & { … }` (or an interface that extends `AdapterReadiness`). Runtime behaviour is unchanged.
- Publish with protocol 0.34.0 and recipe-runner 0.26.0.

## 0.6.0 - 2026-10-07

- Add `AdapterFailurePatterns.environment` (`pattern`, `message`, `userAction`): a failure the target's environment causes (a missing runtime dependency or build output), which neither healing nor the app can fix.
- Publish with protocol 0.34.0 and recipe-runner 0.26.0.

## 0.5.1 - 2026-10-06

- Publish with protocol 0.34.0 and recipe-runner 0.26.0 so consumers share one recipe-runner copy.

## 0.5.0 - 2026-10-06

- **BREAKING:** `observation.performance.start` no longer receives `ports`. The run's ports are in `env`, which now carries the slot's ports, `--cdp-port`/`--watcher-port` and the platform's run environment. `run.runtimeCheck` also runs on the run's ports and environment.
- Add the optional members a library plugin needs: `PlatformAdapter.extends` (the adapter it composes on), `PlatformAdapter.doctor(target)` returning `AdapterDoctorCheck[]` (checks `doctor` reports after the shared ones), `actions.manifestPaths()` (every action manifest the platform declares, parent first) and `actions.adapters()` (action implementations shipped in code).
- Publish with protocol 0.34.0 and recipe-runner 0.25.0.

## 0.4.0 - 2026-10-05

- Add the optional `PlatformAdapter` member `observation` (`AdapterObservation`), moved from the metamask-harness surface: `network.backend(target, env, artifactsDir)` returns the platform's `NetworkCaptureBackend` and `network.actions` lets recipes call `app.network_capture`/`app.network_assert`; `performance.start(context)` returns a `RunObserver` (`onActionEvent`, `finalize`) for the run.
- Publish with protocol 0.34.0 and recipe-runner 0.24.0.

## 0.3.1 - 2026-10-05

- Publish with protocol 0.34.0 and recipe-runner 0.24.0 so consumers share one recipe-runner copy.

## 0.3.0 - 2026-10-05

- **BREAKING:** `AdapterRecording.framed` requires `activePidEnv`, the environment variable that names the recorded browser pid to actions while the recording runs.
- **BREAKING:** `AdapterDiagnostics.walletLog` is replaced by `requestLog: { path(projectRoot), findings(lines) }`; the platform turns its log lines into findings.
- Add the optional `PlatformAdapter` member `run` (`AdapterRun`), moved from the metamask-harness surface: what `run` and `call` need from a platform (`platformOptions`, `pinnedEnv`, `activateEnv`, `envKeys`, `childEnv`, `autoHud`, `teardown`, `prepareRuntime`, `runtimeCheck`, `dependencyBlock`, `violationUserAction`, `launchedBrowser`, `browserProvenance`). `PlatformAdapter<TPlatform, TBrowser>` and `AdapterRun<TPlatform, TBrowser>` take the platform's own run options and browser record as type parameters; `run` members are methods, so such an adapter still fits a registry of `PlatformAdapter`.
- Add the run types `CommandOptions`, `RecipeNodeEvent`, `RecipeRunOptions<TPlatform>`, `AdapterBrowser`, `AdapterRunPrepareContext`, `AdapterDependencyBlock` and `AdapterLogFinding`.
- Add optional `devServer.portFlags`: option names that give the dev-server port to `run` and `call` after `--watcher-port`.
- Publish with protocol 0.34.0 and recipe-runner 0.23.0.

## 0.2.0 - 2026-10-04

- **BREAKING:** `PlatformAdapter` requires `launch(context: AdapterLaunchContext)`: the platform's part of `launch` after the host resolved the adapter, `--heal`, the checkout lock and the `--json-stream` envelope.
- Add optional `PlatformAdapter` members `detect` (match a checkout by `remote.origin.url` or files; any remote match beats any file match), `targets` (positional platform targets such as `ios` that also select the adapter), `flags` (boolean flags the platform adds to `launch` and the other commands) and `failurePatterns` (patterns that classify a failure for bounded healing).
- Add optional `devServer.portEnv`: more environment names the dev server reads its port from, set when a port is given explicitly.
- Add the shared types `AdapterLaunchContext`, `CommandEventStream` (the `--json-stream` events platforms emit: `phase`, `mutation`, `recovery`, `error`, `complete`), `HealPolicy`, `HealState`, `HealMutation` and `HealBoundViolation`.
- Publish with protocol 0.34.0 and recipe-runner 0.23.0.

## 0.1.0 - 2026-10-04

- Add the platform adapter contract: `PlatformAdapter` and its member types, `defineAdapter`, and `createAdapterRegistry`. A registry refuses a duplicate id and any adapter written for another `sdkVersion`. Extracted from the metamask-harness adapter surface; a host extends `PlatformAdapter` with its own members.
- Publish with protocol 0.34.0 and recipe-runner 0.23.0.
