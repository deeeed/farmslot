# capture-helper protocol

## Commands

### `version`

Prints build/provenance JSON to stdout, including stable feature capabilities.

```bash
capture-helper version
```

Example shape:

```json
{
  "name": "@farmslot/capture-helper",
  "binary": "capture-helper",
  "version": "2.2.0",
  "capabilities": [
    "record_session_snapshot",
    "record_session_timing_v1",
    "parallel_sessions_v1",
    "serve_ndjson_v1",
    "output_roots_v1"
  ]
}
```

### `doctor`

Checks runtime readiness. Human-readable output is the default; pass `--json` for the
machine-readable envelope installers and scripts consume.

```bash
capture-helper doctor
capture-helper doctor --json
```

Current checks include:

- macOS version
- native binary presence
- optional `ffmpeg` presence for external workflows
- ScreenCaptureKit window enumeration / Screen Recording permission signal

### `list`

Lists windows.

```bash
capture-helper
capture-helper list --json
```

Human-readable shortcuts:

```bash
capture-helper list --human
capture-helper list -h
capture-helper -l
capture-helper list --on-screen --capturable --human
capture-helper list --all --human
```

Default output is a JSON object:

```json
{
  "type": "windows",
  "count": 1,
  "windows": [
    {
      "id": 12345,
      "title": "Example",
      "app": "ExampleApp",
      "pid": 999,
      "width": 1200,
      "height": 800,
      "x": 0,
      "y": 30,
      "layer": 0,
      "onScreen": true
    }
  ]
}
```

Legacy JSON-lines output is available with:

```bash
capture-helper list --json-lines
capture-helper --list-windows
```

### `resolve`

Resolves target selectors without capturing. Output is JSON on stdout:

```bash
capture-helper resolve --app-name Simulator --window-name "mm-1"
capture-helper resolve --window-id 12345
```

Example shape:

```json
{
  "type": "resolve",
  "selector": "app-name+window-name",
  "candidateCount": 2,
  "selected": { "id": 12345, "title": "mm-1", "app": "Simulator" },
  "candidates": []
}
```

### `snapshot`

Captures a one-frame PNG using the resolved window id. Output is JSON on stdout; image bytes are written to `--output`.

```bash
capture-helper snapshot --window-id 12345 --output screenshot.png
```

On macOS, `snapshot` uses `/usr/sbin/screencapture` after resolving the target; on Linux it grabs one frame via the X11 grabber and encodes it to PNG with `ffmpeg`.

### `capture`

Writes one raw H.264 Annex B stream to stdout.

```bash
capture-helper capture --window-id 12345
capture-helper capture --pid 12345
capture-helper capture --app-name Simulator --window-name "mm-1"
```

Legacy direct flags are also supported:

```bash
capture-helper --window-name "Simulator"
```

### `record`

Records a target to MP4. On macOS this uses a native AVFoundation writer; on Linux it pipes the X11 grabber into `ffmpeg`.

```bash
capture-helper record --window-id 12345 --duration 5 --output evidence.mp4
```

On macOS, `record` resolves the target window, captures frames with ScreenCaptureKit, and writes an MP4 directly with no `ffmpeg` dependency. On Linux, `record` requires `ffmpeg`.

Recording defaults to `--max-size 1440 --max-fps 30`; explicit values override
either default. `capture` and `stream` keep their lower-bandwidth defaults of
`--max-size 720 --max-fps 15`.

On macOS, `record` captures at the display's backing resolution, up to `--max-size`,
and encodes H.264 High (then Main, then Baseline). A Simulator.app or DeviceHub.app
window is cropped to the device screen, including in session snapshots. Finding the
screen needs Accessibility permission; without it, or when the screen cannot be
identified within about 1.5 seconds, the whole window is recorded. `--crop window` always records the whole
window. The crop follows a resize or rotation within about a second, fitted into the
MP4's first frame size.

`record_start` reports `crop` (`content` or `window`), `geometryTrusted` and, when a
simulator window could not be cropped, `untrustedReason`. A `geometry` event with the
same trust fields follows each later crop change.

`record --framed` keeps the MP4 writer running and accepts stdin control commands. This lets automation capture still-image proof from the same ScreenCaptureKit stream instead of starting a second capture against the same window.

```bash
capture-helper record --framed --window-id 12345 --output evidence.mp4
# stdin:
snapshot screenshots/step-1.png
stop
```

Record-session snapshots are PNG files written from the active recording frame. On macOS they are encoded natively in Swift and do not require `ffmpeg`. Consumers should check `version --json` for the `record_session_snapshot` capability before using this protocol.

After recording stops, session snapshot commands fail with `snapshot_failed`
and do not write an output file. This includes a `stop` command, duration limit,
signal, or stream interruption. Use a standalone `snapshot` for fresh evidence
after the session ends.

### Native recording timing

The optional macOS capability `record_session_timing_v1` adds timing to the same
recording session. It is not currently advertised by the Linux backend. Existing
event fields and stdin commands remain compatible.

`record_start`, session `snapshot`, and `record_complete` events carry a unique
`recording_id`. A successful completion includes `timing_path`, naming the sidecar
`<output>.timing.json`. Capture-helper reads finalized MP4 sample times through
AVFoundation; producing this file requires neither ffmpeg nor ffprobe.
`record_ready` is emitted after the first frame is accepted by the writer, with
`recording_id`, `source_time_ms`, and `media_time_ms`. Callers can wait for it before
starting proof actions instead of waiting an arbitrary startup delay.

The sidecar contains `version: 1`, `recording_id`, `video_file` basename,
`video_digest` as `sha256:<hex>`, increasing `frames_ms`, `duration_ms`, `clock`, and
`snapshots`. Frame times are presentation times on the final video's seek clock.
The clock has `source: "coremedia-host-clock"`, `earliest_zero_unix_ms` and
`latest_zero_unix_ms`. These bound media zero using host-clock/wall-clock samples
at recording start and completion. This is clock calibration, not a bound on
visual latency or proof of an action result.

A session snapshot event adds `source_time_ms`, `media_time_ms`, and
`writer_accepted`. `writer_frame_index` is present only when the writer accepted
that source frame. It is provisional until finalization. The sidecar snapshot
record adds `encoded_frame_index` only if that source frame is found in the
finalized MP4. A screenshot can capture a source frame the encoder did not accept;
absence of this index must not be treated as video proof. Screenshots are lossless
PNGs while MP4 encoding is lossy, so corresponding pixels need not be identical.

Consumers verify `recording_id` and `video_digest`, keep the sidecar with the MP4,
and bind their action/proof IDs outside capture-helper. Snapshot paths may need
normalization when publishing an artifact package. A failed recording never
publishes a new completion event; any previous sidecar at the output path is
removed when recording starts. A held last frame is not a new observation.

### Parallel sessions and single-owner broker (`parallel_sessions_v1`)

On macOS, `replayd` identifies unbundled ScreenCaptureKit clients by executable
path, so a second OS process exiting can disrupt streams owned by an earlier
process. To allow concurrent capture without `replayd` interference, macOS
`capture-helper` runs a single-owner local Unix domain socket broker (`daemon`)
and transparently proxies all ScreenCaptureKit commands (`record`, `stream`,
`capture`, `snapshot`, `list`, `resolve`, `doctor`) through it:

- Multiple `record`, `stream`/`capture`, `snapshot`, `list`, `resolve`, and
  `doctor` sessions run concurrently inside the single broker process without
  `capture_busy`. The one exception, since 2.2.0, is a second `record` of a window
  that is already being recorded (see below).
- Each session has isolated `stdout` (binary-safe, e.g. framed H.264 or JSON),
  `stderr` JSON events, `stdin` commands, `windowIndex` namespaces, relative-path
  resolution against the client's working directory, and signal/disconnect
  cancellation (`SIGINT`/`SIGTERM` or client disconnect stops only that session).
- `version` and `permissions` remain direct (no broker required).
- The broker acquires the host-wide exclusive access lock
  (`/tmp/capture-helper-<uid>.lock`) once on startup, binds a `0600` Unix domain
  socket (default `/tmp/capture-helper-<uid>.sock`), and verifies peer UID
  (`getpeereid`) on every connection.
- If no broker is listening when a client starts, the client auto-spawns a
  detached broker with `--idle-timeout 10` (overridable via
  `CAPTURE_HELPER_IDLE_TIMEOUT`). Racing clients converge on the single spawned
  broker. Once active sessions drop to `0` and the idle timeout expires, the
  broker cleanly unlinks its socket, releases the access lock, and exits.
- If the host lock is already held by a legacy non-broker binary or a direct
  `CAPTURE_HELPER_NO_BROKER=1` invocation, competing commands still fail
  immediately with `capture_busy` (and `doctor` preserves its report shape with
  `capture_busy` in `window_enumeration`) without contacting ScreenCaptureKit.

Explicit daemon mode and environment overrides:

```bash
capture-helper daemon [--socket PATH] [--idle-timeout SECONDS]
```

- `--socket PATH` / `CAPTURE_HELPER_SOCKET`: override the Unix socket path
  (default `/tmp/capture-helper-<uid>.sock`).
- `--idle-timeout SECONDS`: exit after `SECONDS` with zero active sessions
  (default `0` when explicitly invoked as `daemon`, `10` when auto-spawned).
- `CAPTURE_HELPER_NO_BROKER=1`: bypass the broker and run directly in a single
  exclusive process (useful for debugging or testing legacy lock behavior).

A client joins the broker that holds the host lock even when that broker listens on
another socket. If that broker is older than `serve_ndjson_v1`, the client reports
`capture_busy` instead.

One window has one recording at a time. A second `record` of the same window exits `1`
with `capture_busy` before it touches its output path or the window. Streams, snapshots
and recordings of other windows are not limited.

An auto-spawned broker keeps only `HOME`, `USER`, `LOGNAME`, `__CF_USER_TEXT_ENCODING`,
`SSH_CONNECTION`, `SSH_CLIENT`, `SSH_TTY` and `CAPTURE_HELPER_*` settings from its starter, without the socket and output roots. It runs in `/`, and has launchd as its parent, so it does not end
with that caller. `PATH`, `TMPDIR` and `DEVELOPER_DIR` come from each session's caller.

### Output roots (`output_roots_v1`)

`CAPTURE_HELPER_OUTPUT_ROOTS` limits where one caller's session may write. It is a JSON
array of absolute directories, for example `["/work/task","/private/tmp/trial"]`. It
applies to `record` (video and timing sidecar), session snapshots, `snapshot` and `serve`
snapshots, and never to other callers of the same broker.

- Paths and roots are compared after resolving symbolic links. A path outside every
  root, or an existing output that is itself a symbolic or hard link, fails with
  `output_not_allowed`. A root that does not exist grants nothing.
- A malformed value fails with `setup_failed`.
- A broker without this capability is refused with `capture_busy` until it exits.

It guards against misdirected output, not against a caller that changes its own
environment. The Linux backend ignores it.

### `serve` (`serve_ndjson_v1`)

`capture-helper serve [--socket PATH]` answers `list`, `resolve` and `snapshot`
requests over one persistent broker connection, so a caller pays for process start
once. Check `version --json` for `serve_ndjson_v1` first. It is macOS only: on other
platforms the command prints a `fatal` line with `unsupported_capability` and exits 1.

stdin and stdout carry one JSON object per line. The first stdout line is `hello`:

```json
{
  "type": "hello",
  "protocol": "serve_ndjson_v1",
  "ops": ["snapshot", "resolve", "list"],
  "brokerVersion": "2.2.0",
  "brokerPid": 4242,
  "brokerStartedAtUnixSeconds": 1797904728,
  "maxRequestBytes": 65536,
  "maxResponseBytes": 8388608
}
```

Requests, and their answers:

```json
{"id":1,"op":"list","params":{"onScreen":true,"capturable":true,"appName":"Simulator"}}
{"id":2,"op":"resolve","params":{"appName":"Simulator","windowName":"mm-1"}}
{"id":"shot-3","op":"snapshot","params":{"windowId":12345,"output":"/abs/screenshot.png"}}
```

```json
{"type":"response","id":1,"ok":true,"result":{"type":"windows","count":0,"windows":[]}}
{"type":"response","id":2,"ok":false,"error":{"code":"window_not_found","message":"…"}}
{"type":"response","id":"shot-3","ok":true,"result":{"type":"snapshot","output":"/abs/screenshot.png","bytes":123456,"selector":"window-id","selected":{}}}
```

- `id` is an integer or a non-empty string of at most 128 bytes. It must not repeat an
  `id` that is still unanswered.
- `list` takes optional `onScreen`, `capturable`, `appName` and `windowName`.
- `resolve` and `snapshot` take exactly one of `windowId`, `pid` or `windowName`;
  `appName` only narrows `windowName`. `snapshot` also needs an absolute `output` path.
- `result` is the object the one-shot command prints. Unknown or mistyped fields are rejected.
- Requests run one at a time. Every non-blank line gets exactly one answer, in request
  order. A line without a usable `id` is answered with `"id":null`.
- Nothing is cached. Each request enumerates windows again. Each `snapshot` captures into a
  new file and renames it over `output`, so an old image there is never reported as a new one.
- A `snapshot` that has not finished capturing after 15 seconds is killed and fails.

Request error codes, besides the ones in [Structured errors](#structured-errors):

| Code                 | Meaning                                                                |
| -------------------- | ---------------------------------------------------------------------- |
| `invalid_json`       | The line is not JSON.                                                  |
| `invalid_request`    | Not an object, bad `id` or `op`, or an unknown field.                  |
| `unknown_op`         | `op` is not `list`, `resolve` or `snapshot`.                           |
| `invalid_params`     | A param is missing, unknown, mistyped or conflicts with another.       |
| `duplicate_id`       | `id` belongs to a request that is still unanswered.                    |
| `request_too_large`  | The line exceeds `maxRequestBytes`. It is discarded up to its newline. |
| `response_too_large` | The answer would exceed `maxResponseBytes`.                            |
| `cancelled`          | The session was stopped before the request finished.                   |

A connection-level failure answers every unanswered request with its error, then ends the
stream with one line and exit status 1:

```json
{ "type": "fatal", "ok": false, "error": { "code": "broker_disconnected", "message": "…" } }
```

| Code                     | Meaning                                                                             |
| ------------------------ | ----------------------------------------------------------------------------------- |
| `broker_disconnected`    | The broker exited, crashed or dropped the connection.                               |
| `input_failed`           | stdin could not be read. A half-received line is not run.                           |
| `broker_protocol_error`  | The broker answered out of order, with another `id`, or with a malformed line.      |
| `too_many_requests`      | More than 64 unanswered requests on a raw broker connection.                        |
| `unsupported_capability` | The running broker predates `serve_ndjson_v1`, or the platform does not support it. |

`capture_busy`, `setup_failed` and `window_server_unavailable` can also end startup. A broker
may be started only before `hello`. After it, `serve` never reconnects or starts another
broker: the caller decides when to run `serve` again.

stdin EOF finishes the requests already sent and exits 0. SIGINT or SIGTERM cancels them,
including a running `screencapture`, answers them with `cancelled` and exits 0. If cancelling
takes longer than 2 seconds the exit status is 128 plus the signal number. A `snapshot`
answered with `cancelled` or any connection-level failure may still replace `output` later, even after
`serve` exits: do not use that file, and give the next `snapshot` a different path. If the broker itself is killed with SIGKILL it cannot stop a
running `screencapture`, which ends on its own and can leave a `capture-helper-*.partial`
file beside `output`.

Callers must keep reading stdout. `serve` stops reading stdin at 32 unanswered requests, and
the broker drops a connection whose output has been blocked for 10 seconds. An open `serve`
keeps its broker alive, so `CAPTURE_HELPER_NO_BROKER=1` commands report `capture_busy`
meanwhile. `serve` itself refuses `CAPTURE_HELPER_NO_BROKER=1`.

### Stream interruption

ScreenCaptureKit can stop a running stream on its own, for example when the
captured app's connection drops (`SCStreamErrorDomain -3805`) or the window goes
away (`-3815`). If `record` has already written frames, it finalizes the MP4 and
its timing sidecar, then emits one terminal event instead of `record_complete`
and exits with status **3**:

```json
{
  "type": "error",
  "code": "stream_interrupted",
  "frames": 2400,
  "media_time_ms": 79966.7,
  "cause": "com.apple.ScreenCaptureKit.SCStreamErrorDomain -3805: Failed during stream due to application connection being interrupted",
  "output": "evidence.mp4",
  "timing_path": "evidence.mp4.timing.json",
  "bytes": 2854120,
  "recording_id": "…",
  "message": "…"
}
```

`frames` and `media_time_ms` describe the last frame the writer accepted. The MP4
is a valid partial recording: keep it as evidence and report the capture as
interrupted rather than discarding it. A `stream_stopped` diagnostic line still
precedes the event. If the stream stops before any frame was written there is
nothing to keep: the command fails with exit status 1 as before.

`capture`/`stream` flush frames already handed to the encoder to stdout, then emit
the same `stream_interrupted` event with the slot `index` used by `added`/`removed`
(no `output`; `frames` counts frames submitted to the encoder), then `removed`. The
order on stderr is `stream_stopped`, `stream_interrupted`, `removed`. A non-framed
`capture` with no window left exits with status 3 (it used to keep running with
nothing to stream); a framed `stream` keeps running so its controller can add windows.

### `stream`

`stream` is capture mode with framed multi-window behavior enabled.

```bash
capture-helper stream --framed --window-id 12345
```

## Framed mode

`--framed` enables multi-window capture and stdin control.

Each stdout frame is prefixed by a 6-byte header:

```text
[4B payload length BE][1B flags][1B window index][payload]
```

- **payload length**: big-endian `uint32`, byte length of the payload that follows.
- **flags**: bit 0 (`flags & 1`) is set when the payload is a keyframe (IDR); other bits are reserved (0).
- **window index**: the slot index assigned to the window in `added` events.

The payload is H.264 Annex B bytes. Window indices are assigned by the helper as windows are added.

## Stdin commands

Commands are line-based and available only in `--framed` mode.

For `stream --framed`:

```text
+name <substring>         Add window by title substring
+match <app>\t<title>     Add window by exact app name + title substring
+pid <int>                Add largest suitable window owned by PID
+id <int>                 Add exact window id
-<index>                  Remove window at index
q                         Stop all windows in this session and exit
```

For `record --framed`:

```text
snapshot <path>          Write a PNG from the active recording stream
stop                     Finalize the MP4 and exit
```

`record --framed` emits `snapshot` events to stderr when a session snapshot is written.

## Framed stream protocol v2

`capture-helper stream --framed --protocol-version 2` negotiates per-window quality, on-demand IDR, Simulator content crop and an 18-byte frame header. Without the flag, v1 above is unchanged. Unknown versions exit `2` with `{"type":"error","code":"unsupported_protocol_version"}`. A v2 client connected to an older broker that cannot run v2 exits `1` without `hello`, so callers fall back to v1.

The first stderr line is:

```json
{
  "type": "hello",
  "protocolVersion": 2,
  "capabilities": ["per-window-config", "idr", "nv12", "crop-roi", "static-reencode", "framed-v2"]
}
```

stdout header, then the Annex B access unit (keyframes carry SPS+PPS+IDR, 4-byte start codes):

```text
[payloadLen:u32BE][flags:u8][windowIndex:u8][captureGen:u16BE][geomGen:u16BE][capturePtsUs:u64BE]
```

Flags: bit0 keyframe, bit1 discontinuity (first frame after a helper-side drop), bit2 geometryTrusted. `captureGen` is the `generation` from `add`; `geomGen` increases when output size or crop changes; `capturePtsUs` is the monotonic capture PTS in microseconds.

stdin is one JSON object per line:

```json
{"cmd":"add","targetId":"ios:<udid>","generation":7,"fps":60,"size":1080,"bitrate":3000000,"cropMode":"content","select":{"pid":123},"udid":"<udid>"}
{"cmd":"reconfigure","index":0,"generation":7,"fps":15,"size":720,"bitrate":800000}
{"cmd":"idr","index":0,"generation":7}
{"cmd":"remove","index":0,"generation":7}
{"cmd":"quit"}
```

`select` is exactly one of `{"pid":n}`, `{"windowId":n}`, `{"title":"..","appName":".."}`. Limits: `fps` 1-60, `size` (long edge px) 64-4096, `bitrate` 50000-100000000. Slot commands are generation-checked: a stale generation is rejected and never touches a successor slot that reused the index. `idr` forces the next frame to a keyframe; on a static screen the retained latest frame is re-encoded as a keyframe right away. stdin EOF also quits.

stderr events:

```json
{"type":"added","targetId":"ios:..","index":0,"generation":7,"width":498,"height":1080,"geomGen":0,"geometryTrusted":true,"codec":"h264","profile":"high","lowLatencyRc":true,"hwAccelerated":true,"fps":60,"bitrate":3000000}
{"type":"add_failed","targetId":"ios:..","generation":7,"error":".."}
{"type":"reconfigured","index":0,"generation":7,"width":332,"height":720,"geomGen":1,"geometryTrusted":true,"codec":"h264","profile":"high","lowLatencyRc":true,"hwAccelerated":true,"fps":15,"bitrate":800000}
{"type":"reconfigure_failed","index":0,"generation":7,"error":".."}
{"type":"removed","index":0,"generation":7}
{"type":"command_rejected","cmd":"remove","index":0,"generation":6,"reason":"stale_generation"}
{"type":"geometry","index":0,"generation":7,"geomGen":2,"width":1080,"height":498,"geometryTrusted":true}
{"type":"geometry","index":0,"generation":7,"geomGen":3,"width":1080,"height":560,"geometryTrusted":false,"untrustedReason":"accessibility_not_trusted"}
{"type":"stats","index":0,"fps":59.8,"frames":598,"cropP95Ms":0.6,"encodeP50Ms":3.1,"encodeP95Ms":9.4}
```

`reason` is `stale_generation`, `no_slot` or `invalid`. A slot that dies on its own (window closed, stream error) also emits `removed` with its generation. `stats` is emitted per window about every 10 s.

Pipeline: each window has its own ScreenCaptureKit config (NV12, `minimumFrameInterval = 1/fps`, `queueDepth = 2`, complete frames only) and its own H.264 session (hardware + low-latency rate control when available, profile High then Main then Baseline, keyframes at most every 4 s). Every encoder property status is checked.

`cropMode:"content"` (Simulator.app, or DeviceHub.app on Xcode 27+, whose window owner is named `Device Hub`) locates the device screen through the Accessibility tree and crops on the GPU before encoding. If Accessibility is not granted, the window cannot be matched to `udid` unambiguously, or the aspect ratio differs from the device type by more than 2%, the window streams uncropped with `geometryTrusted:false`. Geometry is re-checked every second; changes, including a changed `untrustedReason`, emit `geometry` and force an IDR. `cropMode:"none"` streams the whole window with `geometryTrusted:true`.

`added`, `reconfigured` and `geometry` carry `untrustedReason` while `geometryTrusted` is false: `accessibility_not_trusted` (see [Troubleshooting](troubleshooting.md)), `udid_not_found`, `not_simulator_window`, `ax_windows_unavailable`, `ax_window_not_found`, `udid_window_mismatch`, `ambiguous_simulator_window`, `ax_frame_mismatch`, `device_screen_not_found` (Device Hub shows no device screen, for example because the simulator is shut down), `content_aspect_mismatch` or `content_rect_empty`. Treat an unknown value as untrusted.

Backpressure: pending stdout video is capped at 2 MiB per consumer (broker connection or direct stdout). On overflow stale non-key frames are dropped, later deltas for affected windows are dropped until their forced IDR, and that IDR carries the discontinuity flag. Recording and JSON output are not subject to this cap.

## stderr events

The helper writes JSON lines to stderr for capture/stream/record diagnostics. Event examples:

```json
{"type":"added","index":0,"name":"Simulator","width":720,"height":480}
{"type":"add_failed","name":"Simulator","error":"no window matching 'Simulator'"}
{"type":"record_start","output":"evidence.mp4"}
{"type":"record_complete","engine":"native","output":"evidence.mp4","frames":75,"bytes":123456}
{"type":"snapshot","engine":"native","mode":"record_session","output":"screenshots/step-1.png","bytes":123456}
{"type":"removed","index":0}
{"type":"info","msg":"shutting down"}
{"type":"error","msg":"--window-id, --window-name, or --pid is required in non-framed mode"}
```

Consumers should treat stderr as the structured control/diagnostic channel and stdout as binary media for capture/stream commands.

## Doctor diagnostics

`doctor --json` emits stable check IDs and codes so callers can distinguish environment failures:

```json
{
  "type": "doctor",
  "ok": true,
  "checks": [
    { "id": "window_enumeration", "ok": true, "code": "window_enumeration_ok", "required": true }
  ],
  "summary": {
    "requiredFailureCount": 0,
    "optionalFailureCount": 0,
    "requiredFailureCodes": [],
    "optionalFailureCodes": []
  }
}
```

`permissions` on macOS also reports `accessibilityTrusted`, and when it is false `accessibilityCode` (`accessibility_not_trusted`) and `accessibilityRemediation`. Its exit code and other fields describe Screen Recording alone.

`window_enumeration` covers listing only. A listed Simulator or Device Hub window can still show "Connecting display..." or a black screen, so check a `snapshot` before relying on its content.

Stable doctor codes include:

| Code                        | Meaning                                                                      |
| --------------------------- | ---------------------------------------------------------------------------- |
| `macos_supported`           | Current macOS supports ScreenCaptureKit.                                     |
| `unsupported_macos`         | macOS 13.0+ is required.                                                     |
| `native_binary_present`     | Running native binary is executable.                                         |
| `native_binary_missing`     | Running native binary is not executable.                                     |
| `ffmpeg_present`            | `ffmpeg` is available for external workflows.                                |
| `ffmpeg_missing`            | `ffmpeg` is missing. Optional on macOS (native `record`); required on Linux. |
| `screencapture_present`     | `/usr/sbin/screencapture` is available for `snapshot`.                       |
| `screencapture_missing`     | `snapshot` dependency is unavailable.                                        |
| `window_enumeration_ok`     | ScreenCaptureKit can list capturable windows. Their content is not checked.  |
| `no_capturable_windows`     | ScreenCaptureKit worked but no usable app windows were visible.              |
| `screen_recording_denied`   | Screen Recording permission appears denied.                                  |
| `window_server_unavailable` | GUI session / WindowServer appears unavailable.                              |
| `window_enumeration_failed` | Window enumeration failed for another reason.                                |
| `accessibility_trusted`     | Accessibility is granted, so Simulator windows can be cropped.               |
| `accessibility_not_trusted` | Accessibility is missing. Optional: only the Simulator crop needs it.        |

## Structured errors

Command failures emit one JSON line on stderr with a stable error `code`:

```json
{
  "type": "error",
  "code": "target_required",
  "message": "target selector required: --window-id, --pid, or --window-name"
}
```

Current stable codes include:

| Code                    | Meaning                                                                                                                                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `target_required`       | Required selector or output argument is missing.                                                                                                                                                        |
| `window_not_found`      | Target selector was valid, but no matching window was found.                                                                                                                                            |
| `dependency_missing`    | Required external tool such as `screencapture` is missing.                                                                                                                                              |
| `record_failed`         | Record command resolved a window but MP4 writing failed.                                                                                                                                                |
| `snapshot_failed`       | Snapshot command resolved a window but image capture failed.                                                                                                                                            |
| `setup_failed`          | Capture setup failed before streaming could start.                                                                                                                                                      |
| `stream_stopped`        | A running ScreenCaptureKit stream stopped with an error.                                                                                                                                                |
| `stream_interrupted`    | The stream stopped mid-capture; frames captured so far were kept. `record` and non-framed `capture` exit with status 3; framed `stream` keeps running. See [Stream interruption](#stream-interruption). |
| `invalid_index`         | Framed stdin command used an invalid slot index.                                                                                                                                                        |
| `window_slot_not_found` | Framed stdin command referenced a missing slot.                                                                                                                                                         |
| `unknown_command`       | Framed stdin command was not recognized.                                                                                                                                                                |
| `unexpected_error`      | Non-`CaptureError` failure.                                                                                                                                                                             |

## Platform notes (Linux)

On Linux the protocol is identical, with these implementation differences:

- `id` is an **X11 window id (XID)**, not a macOS `CGWindowID`. XIDs are stable for a
  window's lifetime and may be reused after a window is destroyed. The `added`/`removed`
  index protocol insulates framed consumers from raw ids.
- Capture is occlusion-correct via XComposite; H.264 is produced by `ffmpeg`
  (`libx264` by default, `h264_nvenc` opt-in). SPS/PPS are repeated on every keyframe.
- `record_complete.frames` is best-effort on Linux: it is included when `ffprobe`
  (shipped with `ffmpeg`) can count the output frames, and omitted otherwise. macOS
  always reports it.
- `doctor` keeps the same JSON shape and `summary.requiredFailureCodes`, with Linux
  codes: `session_x11` / `session_wayland` / `session_unknown`, `ffmpeg_present` /
  `ffmpeg_missing` (required on Linux), `grabber_compiled` / `grabber_missing`,
  `display_available` / `display_unavailable`, `xcomposite_present` / `xcomposite_missing`,
  `window_enumeration_ok` / `no_capturable_windows`.
- Requires an Xorg session with a logged-in desktop; captured apps must be X11 clients.
- `permissions` shares the stable macOS fields (`permission`, `grantedBefore`, `grantedAfter`,
  `requestAttempted`, `settingsOpenAttempted`, `remediation`) with always-granted values, plus a
  `platform` field. The macOS-only `launcher` object is omitted (X11 has no permission gate).

## Target resolution boundary

The helper intentionally accepts generic window target selectors only. Domain-specific tools should perform their own resolution before invoking it.

Examples:

- Farmslot slot → PID/window/app/title resolution belongs in Farmslot.
- Recipe runner artifact naming belongs in the recipe runner.
- Simulator-specific fallback policy belongs in the caller, not here.
