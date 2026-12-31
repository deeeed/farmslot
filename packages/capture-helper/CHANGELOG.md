# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

- Active-development baseline; add user-facing changes here before release or package publication.

## 2.3.0 - 2027-01-01

- `scripts/qa-fresh-install.sh` ignores an installed Farmslot.app when it checks that the isolated npm install resolves.
- `sign-macos-binary.sh` adds a secure timestamp and the `io.farmslot.capture-helper` identifier when it signs with a Developer ID, so the binary can be notarized. Ad-hoc signing is unchanged.
- `doctor` says that its window enumeration check covers listing only, not whether a listed window shows live content. Check IDs and codes are unchanged.
- A Device Hub window with no device screen, such as a shut down simulator, reports `untrustedReason: "device_screen_not_found"` instead of `content_aspect_mismatch`.
- macOS `record` captures at the display's full resolution, crops Simulator and Device Hub windows to the device screen, and encodes H.264 High at a higher bit rate, so small app text stays readable. `--crop window` keeps the whole window.
- `record_start` reports `crop` and why a simulator window could not be cropped.

## 2.2.0 - 2026-12-28

- `doctor` reports a missing Accessibility grant as `accessibility_not_trusted` with the steps to fix it. It is a warning: only the Simulator content crop needs it.
- Stream protocol v2 `added`, `reconfigured` and `geometry` events carry `untrustedReason` while `geometryTrusted` is false.
- `permissions` reports `accessibilityTrusted` next to the Screen Recording state.
- Refuse a second `record` of a window that is already being recorded with `capture_busy`. Recordings of different windows, and a stream plus a recording of one window, still run together.
- Join the broker that owns the host even when it listens on another socket, instead of reporting `capture_busy`.
- Add `CAPTURE_HELPER_OUTPUT_ROOTS` (`output_roots_v1`): limit where a caller's recordings, sidecars and snapshots may be written.
- Start automatic brokers outside the starting caller's working directory and process tree, and without its `PATH`, `TMPDIR` or credentials.
- `cropMode:"content"` crops Device Hub (Xcode 27+) simulator windows to the device screen, like Simulator.app windows, and no longer trusts the window of a device whose name only contains the requested one.
- An outdated-broker error asks the caller to wait for the shared broker to exit when idle, instead of suggesting to stop it.

## 2.1.0 - 2026-12-22

- Add `capture-helper serve` (macOS, capability `serve_ndjson_v1`): `list`, `resolve` and `snapshot` requests as JSON lines over one persistent broker connection, without a process start per call. A lost broker fails the unanswered requests and ends the process; it is never respawned mid-session.
- A broker-run `snapshot` whose client disconnects or is cancelled now kills its `screencapture` child instead of leaving it running.

## 2.0.1 - 2026-12-21

- Recording snapshots and timing sidecars are staged beside their destination and renamed. Foundation's atomic write staged them in `/var/folders`, so a sandboxed caller that may write only its own directory got `NSCocoaErrorDomain Code=513` saving `frame.png`.
- When the host capture lock can only be opened for reading, as in a blind Farmslot trial's sandbox, `capture-helper` still takes the lock on a read-only descriptor. It writes no holder marker then.

## 2.0.0 - 2026-12-20

- Add `stream --framed --protocol-version 2`: a `hello` capability line, JSON stdin commands (`add`, `reconfigure`, `idr`, `remove`, `quit`) with generation checks, and an 18-byte frame header carrying capture/geometry generations, capture PTS and discontinuity/geometry-trusted flags. v1 streams are unchanged.
- Give each streamed window its own frame rate, size and bitrate, captured as NV12 and encoded with hardware low-latency H.264 (High/Main/Baseline fallback). `idr` on a static window re-encodes the last frame as a keyframe immediately.
- Crop iOS Simulator windows to the device screen via Accessibility (`cropMode:"content"`), streaming the uncropped window with `geometryTrusted:false` when the screen cannot be located reliably.
- Cap pending stream video at 2 MiB per consumer: stale frames are dropped and the stream recovers on a forced keyframe flagged as a discontinuity, instead of buffering seconds of old video.
- Import `capture-helper` v0.4.2 into the Farmslot monorepo as `@farmslot/capture-helper` with workspace-safe scripts (no implicit `postinstall` build during `yarn install`), cross-platform JS tests, and strict publish readiness validation.
- Include broker start time and active session count in broker hello and doctor diagnostics, and record command and start timestamps in host capture lock markers for preflight health checks.
- Ensure `scripts/postinstall.js` restores executable mode (`0755`) on `native/capture-helper` when present so package installs cannot leave the bundled binary non-executable.

## [0.4.2] - 2026-12-02

### Fixed

- Retained `DispatchSourceSignal` instances for `SIGINT`/`SIGTERM` in a static `ProcessSignalStore` so Swift `-O` release ARC optimization no longer drops signal handlers immediately after setup (which previously left `record` and `stream --framed` hanging on `SIGINT`/`SIGTERM` in `0.4.0`–`0.4.1`).
- Added a 500ms monotonic `GracefulSignalGate` debounce so terminal Ctrl-C process-group `SIGINT` plus wrapper forwarding stops cleanly instead of triggering immediate forced exit (`130`).

## [0.4.1] - 2026-12-02

### Fixed

- Guarded `SCShareableContent` window discovery and broker startup on macOS WindowServer session availability (`CGSessionCopyCurrentDictionary()`), preventing non-Aqua/SSH/locked-screen callers from spawning a poisoned host broker or hanging indefinitely in `SCShareableContent.excludingDesktopWindows(...)`.
- Added a bounded 10-second timeout around `SCShareableContent` window enumeration so stalled `WindowServer`/`replayd` calls fail fast with `window_server_unavailable`.
- Made broker client disconnect teardown leak-proof so disconnected clients always release active connection slots, close socket descriptors, and allow idle broker shutdown even if a macOS framework call stalls.

## [0.4.0] - 2026-12-01

### Added

- Single-owner Unix-socket broker (`capture-helper daemon`) enabling concurrent ScreenCaptureKit sessions (`record`, `stream --framed`, `snapshot`, `list`, `resolve`, `doctor`) inside one owner process without `capture_busy` contention or `replayd` stream disruption on client exit.
- Transparent CLI client auto-spawn with idle shutdown (`--idle-timeout`), peer UID verification (`getpeereid`), canonical recording output/sidecar path reservations, and `parallel_sessions_v1` capability advertisement in `version --json`.

### Fixed

- Resolved universal release binaries from `swift build --show-bin-path` in `scripts/build.sh` so stale `.build/apple` artifacts cannot shadow fresh builds.
- Migrated retired `macos-14` GitHub Actions runners to `macos-15`.

## [0.3.5] - 2026-10-19

### Fixed

- Record-session snapshots write a deflated PNG instead of storing the scanlines uncompressed. Same format (8-bit RGBA, no filtering) and the same decoded pixels; a 976x1040 Terminal still drops from 4.06 MB to 342 KB.

## [0.3.4] - 2026-10-16

### Fixed

- Native recording brings an off-screen or minimized selected window onto an active display before capture, preserving its size and exact window identity. A stream that produces no first frame stops after three seconds with a clear visibility error.

## [0.3.3] - 2026-10-14

### Fixed

- ScreenCaptureKit commands now hold exclusive host access for the login user. A competing doctor, list, resolve, snapshot or recording returns `capture_busy` before connecting, so its exit cannot interrupt an active recording through replayd's shared executable identity. Access is released automatically when the process exits.

## [0.3.2] - 2026-10-10

### Fixed

- Record-session snapshots fail with `snapshot_failed` after a stop command, duration limit, signal, or stream interruption instead of returning a cached frame. Already accepted snapshots finish before the stop takes effect.

## [0.3.1] - 2026-10-09

### Fixed

- A ScreenCaptureKit stream that stops mid-recording (e.g. `SCStreamErrorDomain -3805`, app connection interrupted, or `-3815`, window gone) no longer loses the recording. `record` finalizes the MP4 and timing sidecar written so far, emits `{"type":"error","code":"stream_interrupted","frames":N,"media_time_ms":T,"cause":"…"}` and exits with status 3. `capture` emits the same event per window.

### Changed

- A non-framed `capture` whose last window stream is interrupted now exits with status 3 instead of running on with nothing to stream. A framed `stream` keeps running.

## [0.3.0] - 2026-09-28

### Added

- Native recording timing sidecars and concurrent snapshot timestamps, with finalized frame indexes, video digests and explicit screenshot-to-video correspondence.

### Fixed

- Avoid dropping the final repaint through a second rate limiter after ScreenCaptureKit has already limited capture frequency.

## [0.2.6] - 2026-08-02

### Changed

- MP4 evidence recording now defaults to a 1440-pixel maximum dimension at up
  to 30 fps, while live capture and streaming retain their lower-bandwidth
  720-pixel and 15 fps defaults. Both settings remain configurable.

## [0.2.5] - 2026-07-31

### Fixed

- Interrupted ScreenCaptureKit recordings now exit promptly instead of waiting
  forever for an already-stopped stream, preventing stale capture processes from
  breaking later recordings.
- The recording smoke command now runs the real TextEdit capture lifecycle
  instead of only printing command help.

## [0.2.4] - 2026-07-30

### Fixed

- The npm wrapper now forwards termination signals to the native capture process,
  preventing timed-out doctor and recording commands from leaving orphan processes
  while preserving the native command's final exit result.
- Framed recording now exits when ScreenCaptureKit stops the stream, instead of
  waiting indefinitely for another stdin command.

## [0.2.3] - 2026-07-07

### Fixed

- `doctor --request-permission --open-permissions` now requests Screen Recording access
  before readiness checks and always opens the macOS permission pane when requested,
  making first-run setup work from the app that launches `capture-helper`.
- `screen_recording_denied` doctor failures now include launcher and remediation details
  so integrations can tell users to enable the failing app instead of Terminal.

## [0.2.2] - 2026-07-06

### Changed

- `doctor` now defaults to human-readable output on macOS and Linux; pass `--json` for
  machine-readable output (installers/scripts).
- Wrapper `doctor` prints the same human or JSON shape when the bundled binary is missing
  or broken.

### Fixed

- npm `postinstall` no longer exits successfully when the bundled native binary is
  missing or broken and Swift is unavailable — install fails with a teaching message
  pointing at `brew install deeeed/tap/capture-helper` and `npm install -g
@siteed/capture-helper`.
- The npm wrapper now verifies the native binary before dispatch, reports broken-binary
  state from `doctor --json`, and exits non-zero instead of silently failing later.
- Release builds ship a universal macOS binary (arm64 + x86_64), ad-hoc signed with a
  published SHA256 checksum checked at install time.

### Changed

- Homebrew install is documented as `brew install deeeed/tap/capture-helper` (auto-taps;
  no separate `brew tap` step required). The stale repo-local formula was removed — the
  tap at `deeeed/homebrew-tap` is the single source of truth.
- GitHub release asset renamed to `capture-helper-darwin-universal`.

### Added

- CI job installs the packed npm tarball on a runner without Swift and runs `version` +
  `doctor --json`.
- `scripts/sign-macos-binary.sh` for release signing (adhoc by default; set
  `CAPTURE_HELPER_CODESIGN_IDENTITY` for Developer ID + notarization).

## [0.2.1] - 2026-06-09

### Added

- `record --framed` on macOS now accepts `snapshot <path>` and `stop` stdin commands, so automation can write PNG proof frames from the active recording stream without starting a second ScreenCaptureKit capture.
- `version --json` now reports the `record_session_snapshot` capability for protocol consumers.

## [0.2.0] - 2026-06-06

### Added

- **Linux (X11) support.** The same CLI and protocol as macOS, implemented without
  Swift: a Node backend drives a small C grabber (`src/linux/x11-grabber.c`) that does
  occlusion-correct per-window capture via XComposite + XShm, piped into `ffmpeg` for
  H.264. `libx264` by default; `--encoder h264_nvenc` (or `CAPTURE_HELPER_ENCODER`)
  opt-in for hardware encoding. Requires an Xorg session with X11 client apps.
- **Platform-generic backend.** A shared core (`bin/backend.js`) plus a per-platform
  adapter (`bin/platforms/<platform>.js`) and native grabber, so additional platforms
  (e.g. Windows via Windows.Graphics.Capture) reuse the orchestration with no core
  changes. macOS keeps its native ScreenCaptureKit/AVFoundation binary.
- **End-to-end validation harness** (`scripts/e2e/`, `npm run e2e`). Cross-platform:
  a self-contained `Xvfb` sandbox on Linux, a TextEdit window on macOS. Asserts
  `version`/`doctor`/`list`/`resolve`/`snapshot`/`record`/`stream --framed`, including
  decoding the framed H.264.
- `scripts/setup-linux-node.sh` to install dependencies and build the grabber on a node.
- Linux `doctor` checks (`session_type`, `display_available`, `xcomposite_present`,
  `grabber_compiled`, `ffmpeg_present`, `window_enumeration_ok`) sharing the macOS JSON
  shape and `summary.requiredFailureCodes`.
- Update notice: `doctor`/`version` print a one-line hint to stderr when a newer npm
  release is available (cross-platform, best-effort, 24h-cached, short timeout). Disable
  with `--no-update-check` or `CAPTURE_HELPER_SKIP_UPDATE_CHECK=1`. Never runs on capture
  paths.

### Changed

- `package.json` `os` now includes `linux`. `postinstall` builds the native backend for
  the current platform (Swift binary on macOS; `gcc`-compiled grabber on Linux), and
  never hard-fails the install when a toolchain/headers are missing.
- Documentation (`README.md`, `docs/protocol.md`) now covers Linux requirements and the
  cross-platform protocol. On Linux, `id` is an X11 window id (XID), `record` requires
  `ffmpeg`, and `record_complete.frames` is best-effort (present when `ffprobe` is found).

## [0.1.8]

- Hide offscreen windows by default.
- Earlier 0.1.x releases: native MP4 recording, human-readable CLI output, window
  discovery, capture, snapshot, and streaming on macOS (ScreenCaptureKit).

[Unreleased]: https://github.com/deeeed/capture-helper/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/deeeed/capture-helper/compare/v0.3.5...v0.4.0
[0.3.5]: https://github.com/deeeed/capture-helper/compare/v0.3.4...v0.3.5
[0.3.4]: https://github.com/deeeed/capture-helper/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/deeeed/capture-helper/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/deeeed/capture-helper/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/deeeed/capture-helper/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/deeeed/capture-helper/compare/v0.2.6...v0.3.0
[0.2.6]: https://github.com/deeeed/capture-helper/compare/v0.2.5...v0.2.6
[0.2.5]: https://github.com/deeeed/capture-helper/compare/v0.2.4...v0.2.5
[0.2.4]: https://github.com/deeeed/capture-helper/compare/v0.2.3...v0.2.4
[0.2.3]: https://github.com/deeeed/capture-helper/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/deeeed/capture-helper/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/deeeed/capture-helper/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/deeeed/capture-helper/compare/v0.1.8...v0.2.0
[0.1.8]: https://github.com/deeeed/capture-helper/releases/tag/v0.1.8
