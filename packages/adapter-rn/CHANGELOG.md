# Changelog

All notable changes to `@farmslot/adapter-rn` (published as `@farmslot/expo-recipe` up to 0.14.0) are tracked here.

## Unreleased

- Active-development baseline; add user-facing changes here before release or package publication.

## 0.33.3 - 2027-01-01

- iOS recording no longer films a Device Hub or Simulator window that says "Connecting display...", shows a Start button or is black. The window is compared with the simulator's own screen instead of trusted by title; when several share the title, the live one is recorded. A dead Device Hub window is reopened once, then simctl records and the run says why. A window that lost the simulator by the end of the recording is reported as `CAPTURE_INTERRUPTED`.

## 0.33.2 - 2026-12-29

- Align workspace dependency ranges with the @farmslot/agent-runtime@0.57.0, @farmslot/protocol@0.100.0, @farmslot/recipe-runner@0.54.0 release cohort.

## 0.33.1 - 2026-12-28

- Align workspace dependency ranges with the @farmslot/agent-runtime@0.56.0, @farmslot/protocol@0.99.0, @farmslot/recipe-runner@0.53.1 release cohort.

## 0.33.0 - 2026-12-27

- Share the orphaned `agent-device` daemon checks with the gateway's slot cleanup. Reclaiming a device on open behaves as before.
- When a deleted checkout leaves an `agent-device` daemon holding a device, opening that device now stops the orphaned daemon, releases its claim and retries once. A daemon whose state directory exists, or that holds another device, is never stopped.
- Add `withFarmslotMetroConfig` so Expo and React Native apps stop reloading when recipe runs write to `.task/`, `.agent/`, `temp/` and other artifact directories in the app or monorepo root. The React Native CLI wrapper uses the same rules.
- `farmslot-adapter-rn doctor` now fails when a project's Metro config or root `.watchmanconfig` does not ignore recipe output, and prints the fix.
- A failed QA case run on React Native now records its failure against its acceptance criteria instead of dropping it.
- Set `taskAcceptance: 'host'` in `runExpoRecipeDocument`, preserve registered `proofMode`, and write engine claims via `transferEngineClaims` before advancing `latest-valid-recipe-run.json` so bound Expo runs publish once in canonical order.

## 0.32.0 - 2026-12-18

- Export `resolveAgentDeviceStateDir(device, env)`, the agent-device state dir a recipe run uses, so tools that clean up after a run read the same directory.
- Preserve the foreground mobile app when `createAgentDeviceUiTransport().close()` is called by skipping `agent-device`'s app-terminating `sessions.close` by default; add opt-in `terminateAppOnClose` / `close({ terminateApp: true })` for explicit session teardown.
- Add `app.cdp_profile` action (`cdp-profile.ts`, `cdp-profile-client.ts`, `cdp-profile-summary.ts`) supporting Hermes Metro CDP streaming `Tracing` (`ProfileChunk` + iOS `CADisplayLink` frames) with automatic `Profiler` fallback, bounded gzip trace output, JS event-loop stall and RPC payload byte telemetry, source-mapped top JS hotspots, HTML/JSON reports, and regression budget enforcement.

## 0.31.43 - 2026-12-08

- Route iOS `ui.swipe`, `ui.pan`, `ui.drag`, and `ui.long_press` through `agent-device` synthesized XCTest gestures instead of shelling out to `idb` (removing the unused `idbPath` option from `AgentDeviceUiTransportOptions`), avoiding Xcode 27 `SimulatorKit.framework` failures. iOS gesture `duration_ms` must be 16–10000 ms and `hold_ms` must be 1–10000 ms.

## 0.31.42 - 2026-12-07

- Align workspace dependency range with `@farmslot/protocol@^0.94.0`, `@farmslot/agent-runtime@^0.52.0`, and `@farmslot/recipe-runner@^0.52.10`.

## 0.31.41 - 2026-12-02

- Pass `FARMSLOT_AGENT_DEVICE_SESSION` and `FARMSLOT_AGENT_DEVICE_STATE_DIR` through the recipe run environment (without mutating `process.env`) when running through the agent-device UI transport.

## 0.31.40 - 2026-11-30

- Depend on `@farmslot/agent-runtime` 0.51.7, so consumers resolve one copy of `@farmslot/protocol` and `@farmslot/recipe-runner`.

## 0.31.39 - 2026-11-30

- Scroll `ui.capture_surface` with a timed pan instead of a timed swipe. agent-device 0.21.39 rejects a swipe duration, so every scrolling Mobile capture failed with `swipe does not accept durationMs`.

## 0.31.38 - 2026-11-27

- Report why iOS recording falls back to simctl. The warning uses the recorder's existing fallback reason and appears once per recording.

## 0.31.37 - 2026-11-25

- Republished with recipe-runner 0.52.5, so an install resolves one copy of each.

## 0.31.36 - 2026-11-25

- Republished in the 25 Nov cohort release with the other @farmslot packages, so an install resolves one copy of each.

## 0.31.35 - 2026-11-23

- Pin the Recipe Runner 0.52.2 cohort.

## 0.31.34 - 2026-11-21

- Pin the Protocol 0.92.0 producer cohort.

## 0.31.33 - 2026-11-21

- Pin the pending flow and recording timeline producer cohort.

## 0.31.32 - 2026-11-19

- Pin the structural inventory SDK cohort while retaining public protocol 0.91.0.

## 0.31.31 - 2026-11-19

- Pin the qualified invocation-timing SDK cohort with exact package dependencies.

## 0.31.30 - 2026-11-19

- Pin the shared composed-evidence SDK dependency cohort for consistent viewer data.

## 0.31.29 - 2026-11-18

- Align published dependencies with @farmslot/agent-runtime 0.50.0, @farmslot/protocol 0.90.0, @farmslot/recipe-runner 0.48.0.

## 0.31.28 - 2026-11-18

- Update the exact dependency cohort for prepared recipe trees and overall progress.

## 0.31.27 - 2026-11-18

- Align exact internal dependencies with the protocol 0.88.0 release cohort consumed by mm-harness 0.96.33.
- Prefer capture-helper for a uniquely visible selected iOS simulator window; preserve native simctl recording for unavailable/headless capture and stop it with a bounded SIGINT wait without force-killing the client.
- Make the native recorder diagnostic test handle SIGINT directly instead of depending on Bash foreground-child scheduling.

## 0.31.26 - 2026-11-17

- Align exact dependency pins with the JSON proof diagnostic release.

## 0.31.25 - 2026-11-17

- Align exact dependency pins with the implementation-isolated prepared-cache release.

## 0.31.24 - 2026-11-17

- Align exact dependency pins with the task-bound recipe evidence producer patch.

## 0.31.23 - 2026-11-16

- Reuse unchanged Mobile source fingerprints behind fresh source witnesses, including ignored environment-file inputs.

## 0.31.22 - 2026-11-16

- Run issue-buffer commands through the existing CDP broker command session with fresh target resolution.
- Reduce Mobile source-fingerprint Git processes while retaining fresh observations and compatible fingerprints.

## 0.31.21 - 2026-11-15

- Align exact package dependencies with the protocol 0.86.1, runner 0.46.19 and runtime 0.48.2 release cohort.

## 0.31.20 - 2026-11-15

- Align exact package dependencies with the protocol 0.86.0 and runtime 0.48.1 release cohort.

## 0.31.19 - 2026-11-15

- Reuse broker connections for built-in Mobile evaluations and HUD commands, and collect already resolved async results without an initial polling delay, while preserving target checks, deadlines and single execution.

## 0.31.18 - 2026-11-14

- Align published dependencies with the protocol 0.84 and runtime 0.47 release cohort.

## 0.31.17 - 2026-11-14

- Reuse broker sockets for deferred recipe HUD updates while resolving the selected runtime on every update and preserving command deadlines.

## 0.31.16 - 2026-11-13

- Use the runtime 0.46 catalog snapshot contract for hosted task initialization.

## 0.31.15 - 2026-11-13

- Update shared adapter/runtime dependencies for unchanged-call plan reuse.

## 0.31.14 - 2026-11-13

- Republish against protocol 0.83.2, recipe-runner 0.46.15 and adapter-sdk 0.27.5 so consumers load one copy of each.

## 0.31.13 - 2026-11-13

- Republish the 0.31.12 sources against agent-runtime 0.45.11 so consumers load one copy of recipe-runner and adapter-sdk, including the CDP broker that honours `FARMSLOT_BLIND_BROKER_DIR`. Only the version and the dependency pins changed.

## 0.31.12 - 2026-11-13

- Republish against recipe-runner 0.46.14 so consumers load one copy of it, with blind Mobile CDP broker sockets routed into the trial directory.

## 0.31.11 - 2026-11-12

- An iOS simulator recording that stops without writing its file now fails with "simctl recordVideo produced no file", the exit code or signal and the tail of simctl's stderr, instead of a bare ENOENT.
- On the bridge fallback path (apps without `__AGENTIC__.scrollIntoView`, such as MetaMask Mobile), `scroll-view --into-view` centres the target in its scroll container's visible frame, inverted and short lists included, instead of at the container's top edge under fixed headers; it returns the settled `targetRect` and fails when the target is still outside the frame.
- `scroll-view --into-view` on a target with no scroll container (a fixed bottom sheet) answers `ok` with `alreadyInView` and the target rect when the target shows whole inside the window and every ancestor that clips it (overflow hidden or scroll), instead of "No scrollable near testID".

## 0.31.10 - 2026-11-12

- iOS simulator discovery reuses a `simctl list` result for 5 s, so one command that asks for the device inventory twice runs `simctl` once.

## 0.31.9 - 2026-11-10

- Republish against recipe-runner 0.46.12 so consumers load one copy of it, with the fixed-element visibility fix.

## 0.31.8 - 2026-11-09

- Align protocol 0.83.1 and its matching dependency set so legacy path tools keep JSON output clean with one protocol instance.

## 0.31.7 - 2026-11-09

- Republish against runtime 0.45.6 and adapter-sdk 0.27.0 so installed consumers use one copy of each Farmslot dependency.

## 0.31.6 - 2026-11-09

- Republish against protocol 0.83.0 and the matching worker package set so consumers load one copy of each Farmslot dependency.

## 0.31.5 - 2026-11-09

- Republish against protocol 0.82.3 and the matching runtime package set so consumers load one copy of each Farmslot package.

## 0.31.4 - 2026-11-08

- Republish against protocol 0.82.2 and the current package set, so consumers load one copy of each Farmslot package.

## 0.31.3 - 2026-11-06

- Align the published runtime pin with task lifecycle status so installed harnesses retain one runtime copy.

## 0.31.2 - 2026-11-04

- Align published dependencies with the native delegation and recording-tail release cohort.

## 0.31.1 - 2026-11-03

- Align published dependency pins with the coordinated protocol, recorded-evidence and duplicate-timestamp timeline fixes.

## 0.31.0 - 2026-11-02

- `app.performance_capture` measures native UI frames on the slot's Android device from `adb shell dumpsys gfxinfo <app> framestats`. `phase: "start"` and `phase: "end"` bound a named window. The end writes `performance/<id>-summary.json`: the frame summary; the lowest FPS over any 500 ms of continuous rendering (recipe-runner's `lowestWindowedFps`, frames up to 100 ms apart), so a slow cadence or steady slow frames fail; and the latency of every `ui.press` and `ui.key_press`, overall and per target. A press in the end node's `shown_markers` runs from the frame that handled the touch past its screen's `[farmslot-perf] shown <screen>` logcat line (streamed with `adb logcat -v monotonic`, the frames' clock), which the app logs after React commits the screen, e.g. from the second `requestAnimationFrame` after focus: a press ends at the end of the last frame that started by two vsyncs after the screen's post-commit marker, or at the marker when that is later. It can over-read by up to ~2 light frames, and could still miss a mount frame that starts more than two vsyncs after the marker (not seen in 24 Pixel 6 presses); the report says so. No line before the next press leaves it untimed. Any other press, and every press in a window whose app logged no such line (noted), runs to the first frame that stands out as its mount within 600 ms, or past that up to 900 ms, after a pause too, a frame with a whole frame budget of UI-thread work; or to the first frame when none does. Devices before Android 12 leave presses untimed and say why. Given a `budget`, the window gets a verdict: failures name the metric, the limit, the measured value, the target and, given a `baseline`, its value. A coverage gap (failed polls, frames gfxinfo overwrote), or frames with no refresh budget, make it `inconclusive` whatever else failed, never a pass. `targets` are reported, never failed on. `<id>-frames.json` keeps the frames the latencies were read from. `phase: "report"` writes one report with the device, the app build and the checkout's HEAD, and fails when a window broke its budget or is inconclusive. A project enables it by declaring the action in its manifest with `"execution_capabilities": []`.
- New `@farmslot/adapter-rn/performance-observer` export, moved from mm-harness: `createAndroidGfxinfoPerformanceBackend({ serial, packageId, adbPath, shownMarkers })` (no MetaMask package default; `shownMarkers` also reads the app's shown lines from logcat) and `createReactNativeTracePerformanceBackend(client, { kind, platform, markerPrefix })` for a CDP host such as Hermes on iOS. Android frame samples also mark the frames that handled input and their UI-thread time.
- Align `@farmslot/recipe-runner` 0.46.4 and `@farmslot/agent-runtime` 0.39.26.

## 0.30.0 - 2026-11-02

- `run` takes `--recording-reason=<why>` and passes it to the recipe runner, which requires a reason to run a UI recipe with `--record-video=off` (for example on a physical phone, where nothing outside the app may be recorded).
- Align `@farmslot/recipe-runner` 0.46.3, `@farmslot/agent-runtime` 0.39.23 and `@farmslot/protocol` 0.74.10.

## 0.29.2 - 2026-10-29

- Align protocol 0.74.0, task runtime 0.39.8 and recorder runtime 0.46.2.

## 0.29.1 - 2026-10-21

- Align with `@farmslot/protocol` 0.61.0, `@farmslot/recipe-runner` 0.46.1, `@farmslot/agent-runtime` 0.37.0.

## 0.29.0 - 2026-10-20

- The native recipe HUD drops the default RUN badge so the two-line intent gets the full width at 13px/17px, and adds a tiny muted row with the step that just finished (`✓`/`✗`) and `N/M`, within the unchanged 360 by 88 panel. A caller-supplied `text.badge` still renders.

## 0.28.0 - 2026-10-19

- Align with `@farmslot/protocol` 0.59.0, `@farmslot/recipe-runner` 0.45.0 and `@farmslot/agent-runtime` 0.35.0.

## 0.27.0 - 2026-10-19

- Align with `@farmslot/protocol` 0.58.0, `@farmslot/recipe-runner` 0.44.0 and `@farmslot/agent-runtime` 0.34.0.

## 0.26.0 - 2026-10-19

- Align with `@farmslot/agent-runtime` 0.33.0 and `@farmslot/recipe-runner` 0.43.0.

## 0.25.0 - 2026-10-19

- Align with `@farmslot/protocol` 0.57.0, `@farmslot/recipe-runner` 0.42.0 and `@farmslot/agent-runtime` 0.32.0.

## 0.24.0 - 2026-10-19

- Align with `@farmslot/protocol` 0.56.0, `@farmslot/agent-runtime` 0.31.0 and `@farmslot/recipe-runner` 0.41.0.

## 0.23.0 - 2026-10-19

- Align with `@farmslot/agent-runtime` 0.30.0 and `@farmslot/recipe-runner` 0.40.0.

## 0.22.29 - 2026-10-18

- After a segment restart, the Android recorder's `ready()` resolves only once the new segment has recorded one `EVIDENCE_PADDING_MS` past its frame zero, so the next proof node gets the same 1 s lead-in as the first (ADR-062 Amendment 16). On a QA-03 replay, a node that started right after the 150 s roll fell outside both segments and kept AC-1..3 weak.

## 0.22.28 - 2026-10-18

- Moves to `@farmslot/recipe-runner` 0.39.5 and `@farmslot/agent-runtime` 0.29.5.

## 0.22.27 - 2026-10-18

- Android `adb screenrecord` starts each segment only once its file has its first bytes, and times the segment from its start to those bytes instead of the process lifetime, which a static screen before the stop could stretch by seconds. Its recording exposes `ready()`: the next proof node waits for a restarted segment, and a segment older than 150 s is restarted there, between proof nodes, instead of hitting the 180 s limit inside one (ADR-062 Amendment 15).
- Moves to `@farmslot/recipe-runner` 0.39.4 and `@farmslot/agent-runtime` 0.29.4.

## 0.22.26 - 2026-10-18

- Align with `@farmslot/recipe-runner` 0.39.3, whose full-run recording starts before the first proof node, and `@farmslot/agent-runtime` 0.29.3.

## 0.22.25 - 2026-10-18

- Align with `@farmslot/agent-runtime` 0.29.2, whose QA task acceptance ledger merges case executions by criterion, `@farmslot/protocol` 0.55.0 and `@farmslot/recipe-runner` 0.39.2.

## 0.22.24 - 2026-10-17

- Align with `@farmslot/recipe-runner` 0.39.1, whose network capture summaries redact credential-like path segments.

## 0.22.23 - 2026-10-17

- Align the worker dependency set with Send back repairs and Protocol 0.54.0.

## 0.22.22 - 2026-10-16

- Align the worker dependency set with parent acceptance inheritance and Protocol 0.53.0.

## 0.22.21 - 2026-10-16

- Align the worker dependency set with Protocol 0.52.0 and default pipeline visual review.

## 0.22.20 - 2026-10-16

- Align the worker dependency set with Protocol 0.51.0.

## 0.22.19 - 2026-10-16

- Consume the recipe-runner 0.38.1 still-filename fix throughout the worker dependency set.

## 0.22.18 - 2026-10-16

- Align the worker dependency set with Protocol 0.50.0 and the qualified one-tap visual review readers.

## 0.22.17 - 2026-10-16

- Align the worker dependency set with Protocol 0.49.0 person-device sessions.

## 0.22.16 - 2026-10-15

- Use runtime 0.25.1 for retained task input lookup.

## 0.22.15 - 2026-10-15

- Use the retained task-tooling runtime dependency set.

## 0.22.14 - 2026-10-15

- Use the operator-wait runtime and protocol dependency set.

## 0.22.13 - 2026-10-15

- Consume the plain `ActionHandler` contract.

## 0.22.12 - 2026-10-15

- Align the published dependency set with protocol 0.47.0 initial resource proof modes.

## 0.22.11 - 2026-10-15

- Use agent-runtime 0.23.1 for native review account preflight and isolated account hooks.

## 0.22.10 - 2026-10-15

- Keep source and review diff identities stable across user Git settings; disable external diff and text conversion.

## 0.22.9 - 2026-10-15

- Align the installed dependency closure with protocol 0.45.0 and retained-run stack attachment.

## 0.22.8 - 2026-10-15

- Rotate Android capture at 180 seconds, retain ordered original segments and stop owned recorder processes on interruption.

## 0.22.7 - 2026-10-15

- Use the coordinated window screenshot engine dependency closure.

## 0.22.6 - 2026-10-15

- Use agent-runtime 0.22.1 for verified stopped-host recovery while preserving native session journals.

## 0.22.5 - 2026-10-15

- Align the installed worker dependency closure with protocol 0.44.0 and provenance-bound branch maintenance.

## 0.22.4 - 2026-10-14

- Use agent-runtime 0.21.3 for guarded farm review startup.

## 0.22.3 - 2026-10-14

- Align native recipe helpers with agent-runtime 0.21.2 and its shared SDK dependency.

## 0.22.2 - 2026-10-14

- Align runtime dependencies with recipe-runner 0.34.1 so installed adapters and recipe hosts use one engine version.

## 0.22.1 - 2026-10-14

- Use the coordinated recipe release for content-based dependency readiness and engine-owned evidence manifests.

## 0.22.0 - 2026-10-14

- Transport task-bound recipe registration and selected engine verdicts through the shared task ledger.
- Observe enabled-state waits from qualified native accessibility snapshots without opening the app; reject ambiguous or unknown state.

## 0.21.0 - 2026-10-13

- Honor HUD top/bottom placement through automatic progress and capture the painted final outcome. Native HUD consumers need the optional `react-native-safe-area-context` peer.

## 0.20.1 - 2026-10-12

- Update shared runtime dependencies for bounded recipe log observations.

- Record the explicitly selected Android device in native recipe proofs.

## 0.20.0 - 2026-10-12

- **BREAKING:** Return original native recording segments and measured/untimed results through the shared contract. Keep one simulator recorder and replace string-prefixed target sentinels with typed targets (ADR-062).
- Keep recipe HUD intent on two bounded lines through the shared display policy, with authoring warnings above 80 characters and errors above 120.

## 0.19.10 - 2026-10-11

- Align published runtime dependencies with recipe-runner 0.29.0 for shared cancellation and execution.

## 0.19.9 - 2026-10-11

- Align Farmslot runtime dependencies with protocol 0.37.0 and recipe-runner 0.28.5 so consumers resolve one copy of each package.

## 0.19.8 - 2026-10-10

- Publish with protocol 0.36.0 and recipe-runner 0.28.4 so consumers share one dependency copy. No code change.

## 0.19.7 - 2026-10-10

- Publish with protocol 0.35.2 and recipe-runner 0.28.3 so consumers share one protocol and one recipe-runner copy. No code change.

## 0.19.6 - 2026-10-09

- `hasMatchingRoute` and `matchesBridgeTarget` accept the manufacturer-prefixed name a physical Android device reports in its bridge snapshot ("Google Pixel 6a" for the pin "Pixel 6a"). They accepted only the Metro form ("Pixel 6a - 17 - API 37"), so wait-for-bridge never saw the Pixel 6a as ready and launch failed after its full timeout. The model must be whole trailing words ("Pixel 6" does not match "Google Pixel 6a"), the serial must not be an `emulator-` serial, and two manufacturer-prefixed entries on one Metro (counting one that has not reported a platform yet) count as no match. `manufacturerNameMatches(deviceName, androidName, adbSerial)` is exported so mm-harness applies the same rule.
- Publish with protocol 0.35.1 and recipe-runner 0.28.2.

## 0.19.5 - 2026-10-09

- Publish with protocol 0.35.1 and recipe-runner 0.28.2 so consumers share one protocol and one recipe-runner copy. No code change.

## 0.19.4 - 2026-10-09

- Publish with protocol 0.35.0 and recipe-runner 0.28.1 so consumers share one recipe-runner copy. No code change.

## 0.19.3 - 2026-10-09

- Publish with protocol 0.35.0 and recipe-runner 0.28.0 so consumers share one protocol and one recipe-runner copy. No code change.

## 0.19.2 - 2026-10-09

- Publish with protocol 0.34.0 and recipe-runner 0.27.1 so consumers share one recipe-runner copy. No code change.

## 0.19.1 - 2026-10-08

- Publish with protocol 0.34.0 and recipe-runner 0.27.0 so consumers share one recipe-runner copy. No code change.

## 0.19.0 - 2026-10-08

- Add `metroBundleProgress(line)`: the percent and module counts of a Metro or Expo bundle progress line, ready for a stage's `progress`.
- Publish with protocol 0.34.0 and recipe-runner 0.26.0.

## 0.18.0 - 2026-10-06

- **Breaking:** `summarizeFrames`, `FrameSample` and `FrameMetricSummary` are no longer exported from the index. They moved to `@farmslot/recipe-runner/runtime/cdp-trace`, unchanged; import them from there.
- Publish with protocol 0.34.0 and recipe-runner 0.26.0.

## 0.17.1 - 2026-10-06

- Publish with protocol 0.34.0 and recipe-runner 0.25.0 so consumers share one recipe-runner copy.

## 0.17.0 - 2026-10-05

- Add `bridge-runtime/bridge-core.cjs`, the generic Hermes CDP bridge CLI moved from mm-harness. `runBridgeCli(config)` runs the built-in commands (navigation, eval, UI gestures and input, scrolling and scroll-transition timing, Sentry debug, HUD steps, profiler, in-app issues, network capture), target selection over the CDP broker or a direct connection, the debugger-slot lock and typed errors. The host supplies its own commands, route table, recovery hints, help lines, perf markers and readiness check; a host command that reuses a built-in name throws at startup. The iOS and Android key and tap fallbacks read `RECIPE_RN_IDB_PATH` / `RECIPE_RN_ADB_PATH`.
- Publish with protocol 0.34.0 and recipe-runner 0.24.0.

## 0.16.0 - 2026-10-05

- Add the generic React Native runtime, moved from mm-harness:
  - **Bridge runtime:** the Hermes CDP libraries in `bridge-runtime/lib/*.cjs` (target discovery, ws client, devtools proxy, eval, error codes, port config, console format, in-app issue buffer snippets) and `bridge-runtime/console-forwarder.cjs`.
  - **Metro:** the config wrapper, detached launcher and log helpers in `metro/*.cjs`.
  - **From the index:** adb/idb discovery (`resolveMobileToolPath`, overridable with `RECIPE_RN_ADB_PATH`/`RECIPE_RN_IDB_PATH`), `listConnectedDevices`, the Android and iOS-simulator video recorders, `summarizeFrames`, and Metro-env and source fingerprints with recorded baselines. The project supplies the input lists and marker paths. Hosts set `RECIPE_RN_EXPLICIT_PLATFORM` and `RECIPE_RN_METRO_*` for the bridge and the Metro wrapper.
- `--help` and `doctor` now print "Farmslot React Native adapter" (they still said "Farmslot Expo Recipe").
- Publish with protocol 0.34.0 and recipe-runner 0.24.0.

## 0.15.0 - 2026-10-05

- **Breaking:** renamed from `@farmslot/expo-recipe`, with no alias package. The bin is now `farmslot-adapter-rn` (was `farmslot-expo-recipe`), and `init` writes `recipe:*` scripts that call it. Run provenance and the bundled recipe source report `@farmslot/adapter-rn`. `runExpoRecipeCli` and `EXPO_RECIPE_PACKAGE_VERSIONS` are now `runAdapterRnCli` and `ADAPTER_RN_PACKAGE_VERSIONS`. Expo-specific APIs (`installExpoRecipeScaffold`, `runExpoRecipeDoctor`, `runExpoRecipeDocument`, …) keep their names.
- Publish with protocol 0.34.0 and recipe-runner 0.23.0.

## 0.14.0 - 2026-10-04

- Depend on `@farmslot/recipe-runner` (renamed from `@farmslot/recipe-harness`).
- Publish with protocol 0.34.0 and recipe-runner 0.23.0.

## 0.13.1 - 2026-10-03

- Publish with recipe-harness 0.22.1 so consumers share one recipe-harness copy.

## 0.13.0 - 2026-10-02

- Provide `@farmslot/expo-recipe` to recipe libraries that declare it in `requires`.
- Publish with protocol 0.34.0 and recipe-harness 0.22.0 so consumers share one protocol and runtime.

## 0.12.2 - 2026-09-29

- Publish with protocol 0.33.0 and recipe-harness 0.21.1 so consumers share one protocol and runtime.

## 0.12.1 - 2026-09-28

- Publish against protocol 0.32.0 and recipe-harness 0.20.0 so downstream installs share one protocol and recording runtime.

## 0.12.0 - 2026-09-27

- Agent Device `ui.scroll` maps one-axis `delta_x`/`delta_y` to a relative direction and pixel scroll, and rejects absolute `offset_x`/`offset_y` instead of ignoring them.

## 0.11.0 - 2026-09-20

- Published against `@farmslot/protocol` 0.30.0 so one protocol copy serves every dependent (child checklist units and the acceptance ledger arrive through that pin).

## 0.10.0 - 2026-09-18

- Publish against `@farmslot/protocol` 0.29.0 so downstream installs resolve one protocol version.

## 0.9.2 - 2026-09-17

- Publish against `@farmslot/protocol` 0.28.0 so a consumer that also installs `@farmslot/agent-runtime` 0.10.0 resolves one protocol copy.

## 0.9.1 - 2026-09-13

- Publish against `@farmslot/protocol` 0.26.0 so a consumer that also installs `@farmslot/agent-runtime` 0.9.0 resolves one protocol copy.

## 0.9.0 - 2026-09-07

- Expose transport-owned `open()` so native consumers can inspect before interacting without reopening the same session; pair it with `close()`.

## 0.8.2 - 2026-08-14

- fix: require `test_id` for verifiable Android input replacement, retry empty placeholders with bounded chunked clearing, and fail closed when the field cannot be observed.
- fix: send `Back` through native navigation, require observable keyboard effects for `Escape`, `Enter`, and `Return` on Android and iOS, and honor the recipe node timeout while waiting for the resulting UI to settle.

## 0.8.1 - 2026-08-14

- Publish against `@farmslot/recipe-harness` 0.15.0 so consumers use one Recipe Protocol 0.21.0 runtime.

## 0.8.0 - 2026-08-14

- fix: route standard Back, Escape, Enter, and Return key presses through the native device keyboard on opaque Android and iOS runtimes, then wait for the resulting UI transition.
- fix: verify Android `ui.set_input` replacement, preserve exact whitespace, distinguish labels from values, and prove masked-field clearing before retrying.
- Publish against `@farmslot/protocol` 0.21.

## 0.7.1 - 2026-08-03

- fix: expose the canonical native UI action set from the package root so consumers can verify provider capability wiring without duplicating it.

## 0.7.0 - 2026-08-03

- fix: make native full-surface capture reliably target explicit scroll views, tolerate dropped iOS swipes, and stop at the requested end marker.
- feat: add opt-in `ui.capture_surface` support for native Expo recipes, including targetable scroll surfaces, bounded full-height stitching, virtualized-list end detection, and position restoration. Publish against `@farmslot/protocol` 0.18.0 and `@farmslot/recipe-harness` 0.14.0.

## 0.6.0 - 2026-08-02

- feat: drive swipe, pan, drag, and `hold_ms` long-press recipe actions through the assigned native device, select Android devices by ADB serial, retry failed tool/device discovery, reject unsupported native paths before execution, and retain resolved coordinate phases. Publish against `@farmslot/protocol` 0.16.0 and `@farmslot/recipe-harness` 0.12.0.

## 0.5.0 - 2026-08-01

- **BREAKING:** Remove the `WATCHER_PORT` fallback and implicit port `7677`; Metro-backed actions now require `FARMSLOT_RECIPE_METRO_PORT` or `METRO_PORT` set to an integer from 1 through 65535. Port resolution remains lazy, so headless and native-only runs do not require either variable.
- Publish against `@farmslot/protocol` 0.15.0 and `@farmslot/recipe-harness` 0.11.1 so Expo consumers receive structured suite evidence and idempotent iOS lifecycle restarts.

## 0.4.0 - 2026-07-24

- Accept root recipe parameters and task-local composed recipes.
- Enforce assigned-device context for native actions anywhere in the resolved recipe graph.
- Generate strict keyed Action Manifest v1 templates.

## 0.3.0 - 2026-07-19

- Security: recipe runs honor inherited source provenance before device actions

## 0.2.0 - 2026-07-12

- Drive Expo and React Native recipe UI actions through Agent Device on the simulator or device assigned by Farmslot, including passive native UI observations and screenshot artifacts.

## 0.1.2 - 2026-07-09

- chore: stamp the generated Expo config recipe with the canonical Recipe Protocol v1 `$schema` URL.

## 0.1.1

- Make the generated HUD compact, wrapping, and configurable for client apps.

## 0.1.0

- Initial public release of the Expo recipe adapter, CLI, and template assets.
