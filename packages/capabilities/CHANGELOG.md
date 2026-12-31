# Changelog

All notable changes to `@farmslot/capabilities` are tracked here.

## Unreleased

- Active-development baseline; add user-facing changes here before release or package publication.

## 0.9.3 - 2027-01-01

- Align workspace dependency ranges with the @farmslot/protocol@0.101.0 release cohort.

## 0.9.2 - 2026-12-29

- Leave dependency, build output and cache directories (`node_modules`, `dist`, `.next`, `Pods` and others, at any depth) out of workspace watches unless they hold a tracked file, along with Git's object store. On Linux they no longer use up the system's file watchers.
- Poll a workspace every 30 seconds, with one warning, when the system has no watcher or file descriptor left, and watch it again once it can.

## 0.9.1 - 2026-12-28

- Align workspace dependency ranges with the @farmslot/protocol@0.99.0 release cohort.

## 0.9.0 - 2026-12-27

- Vendor the unmodified scrcpy-server v3.1 (Apache-2.0) with its upstream LICENSE and a NOTICE under `assets/`, and publish `assets/` with the package.
- Add the `@farmslot/capabilities/scrcpy-server` export: `SCRCPY_SERVER_VERSION`, `SCRCPY_SERVER_SHA256`, `scrcpyServerJarPath()` and `verifyScrcpyServerJar()`, which rejects a JAR whose SHA-256 differs from the pinned upstream hash.
- Add a workspace file indexer that lists with Git, ripgrep or a directory walk, and keeps recent lists to answer with deltas.

## 0.8.0 - 2026-12-18

- Add `@farmslot/capabilities/storage-volume`: whether the external volume a path lives on is mounted, and a watch for it.

## 0.7.15 - 2026-12-08

- Active-development baseline; add user-facing changes here before release or package publication.
- Align published workspace dependency range with `@farmslot/protocol@^0.95.0`.

## 0.7.14 - 2026-12-07

- Align workspace dependency range with `@farmslot/protocol@^0.94.0`.

## 0.7.13 - 2026-12-02

- Republish on @farmslot/protocol@0.93.0.

## 0.7.12 - 2026-11-30

- Ship compiled `dist/` output (`build` script, `main`/`exports` point at `dist/`), so the compiled gateway and node load it with plain `node`.

## 0.7.11 - 2026-11-25

- Republished in the 25 Nov cohort release with the other @farmslot packages, so an install resolves one copy of each.

## 0.7.10 - 2026-11-21

- Pin the Protocol 0.92.0 producer cohort.

## 0.7.9 - 2026-11-19

- Pin the qualified invocation-timing SDK cohort with exact package dependencies.

## 0.7.8 - 2026-11-18

- Align published dependencies with @farmslot/protocol 0.90.0.

## 0.7.7 - 2026-11-18

- Update the exact dependency cohort for prepared recipe trees and overall progress.

## 0.7.6 - 2026-11-18

- Align exact internal dependencies with the protocol 0.88.0 release cohort consumed by mm-harness 0.96.33.

## 0.7.5 - 2026-11-16

- Align exact package dependencies with the protocol 0.87.0 and adapter SDK 0.28.0 cohort.

## 0.7.4 - 2026-11-15

- Align exact package dependencies with the protocol 0.86.1, runner 0.46.19 and runtime 0.48.2 release cohort.

## 0.7.3 - 2026-11-15

- Align exact package dependencies with the protocol 0.86.0 and runtime 0.48.1 release cohort.

## 0.7.2 - 2026-11-15

- Align exact package dependencies with the protocol 0.85.0 and runtime 0.48.0 release cohort.

## 0.7.1 - 2026-11-14

- Align published dependencies with the protocol 0.84 and runtime 0.47 release cohort.

## 0.7.0 - 2026-11-07

- Support notification-only file watches and ranged append reads for retained terminal conversations.

## 0.6.4 - 2026-11-04

- Align published dependencies with the native delegation and recording-tail release cohort.

## 0.6.3 - 2026-11-03

- Align published dependency pins with the coordinated protocol, recorded-evidence and duplicate-timestamp timeline fixes.

## 0.6.2 - 2026-10-29

- Observe opened workspace names, bytes and linked-worktree Git metadata through one owned filesystem source.
- Report unavailable file observation watches rather than silently admitting missing parents or failed watchers.
- Report optional file-deletion and read-error observations, recover identical contents after an unavailable state, and discard late reads after replacement or stop.

## 0.6.1 - 2026-10-21

- Align with `@farmslot/protocol` 0.61.0.

## 0.6.0 - 2026-10-20

- Align with `@farmslot/protocol` 0.60.0.

## 0.5.0 - 2026-10-19

- Align with `@farmslot/protocol` 0.59.0.

## 0.4.0 - 2026-10-19

- Align with `@farmslot/protocol` 0.58.0.

## 0.3.0 - 2026-10-19

- Align with `@farmslot/protocol` 0.57.0.

## 0.2.0 - 2026-10-19

- Align with `@farmslot/protocol` 0.56.0.

## 0.1.15 - 2026-10-18

- Align with `@farmslot/protocol` 0.55.0.

## 0.1.14 - 2026-10-17

- Align the worker dependency set with Send back repairs and Protocol 0.54.0.

## 0.1.13 - 2026-10-16

- Align the worker dependency set with Protocol 0.50.0 and the qualified one-tap visual review readers.

## 0.1.12 - 2026-10-16

- Align the worker dependency set with Protocol 0.49.0 person-device sessions.

## 0.1.11 - 2026-10-15

- Use the operator-wait runtime and protocol dependency set.

## 0.1.10 - 2026-10-15

- Align the published dependency set with protocol 0.47.0 initial resource proof modes.

## 0.1.9 - 2026-10-15

- Align the published dependency closure with protocol 0.46.0 and the merged runtime fixes.

## 0.1.8 - 2026-10-15

- Align the installed dependency closure with protocol 0.45.0 and retained-run stack attachment.

## 0.1.7 - 2026-10-14

- Align public dependencies with protocol 0.43.1 and its optional HUD conformance guard.

## 0.1.6 - 2026-10-10

- Publish with protocol 0.36.0 so consumers share one dependency copy. No code change.

## 0.1.5 - 2026-10-10

- Publish with protocol 0.35.2 so consumers share one protocol copy. No code change.

## 0.1.4 - 2026-10-09

- Publish with protocol 0.35.1 so consumers share one protocol copy. No code change.

## 0.1.3 - 2026-10-09

- Publish with protocol 0.35.0 so consumers share one protocol copy. No code change.

## 0.1.2 - 2026-09-20

- Publishable manifest: MIT license file and metadata, an explicit `files` list (source only, no tests) and public access, so the package ships through the shared npm release group.

## 0.1.1 - 2026-08-21

- Keep `fs-watch` attached across atomic file replacements so remote checklist progress
  continues after the first marked step.

## 0.1.0 - 2026-07-01

- Initial package (ADR-046): machine-local capability primitives shared by the node
  (primary owner) and the gateway (local fallback when no node).
- `fs-watch` — `watchFile()` native file-change watch primitive.
- `screen-frame` — `encodeNodeFrame()` / `decodeNodeFrame()` node→gateway capture-frame
  envelope codec.
- `screen-h264` — `createH264FrameSplitter()` raw H.264 stream frame splitter.
