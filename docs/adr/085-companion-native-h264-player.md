# ADR-085: Native H.264 player for Companion device video

**Status:** Accepted
**Date:** 2026-12-30
**Owner:** Arthur / Farmslot
**Approval:** Arthur approved all three questions, then the two amendments and three Phase 2 details, on 2026-12-30. See [Approval](#approval).
**Amended:** 2026-12-30, after Phase 0. Arthur approved two iOS changes. See [Phase 0 result](#phase-0-result).
**Delivery:** Targets Companion `0.20.0`. Phase 0 passed. Phases 1 and 2 are built, with the player off by default. Phase 3 turns it on.
**Extends:** [ADR-012](012-device-screen-streaming.md), which owns H.264 capture and binary WebSocket delivery
**Supports:** [Mobile Companion PRD](../PRD-mobile-companion-canonical.md)

Source comments cite ADR-081 for the v2 stream. That record is not in `docs/adr/`, so this ADR treats the code as the contract. I checked paths against `main` at `787720ef02`.

## Decision

Companion decodes and displays device video in a local Expo module, `farmslot-device-video`. Frames go from the `farmslot-websocket` native socket to the native decoder. No video byte enters JavaScript.

- **iOS 17.4 and later:** `VTDecompressionSession` decodes, and `AVSampleBufferDisplayLayer` displays the decoded pixel buffers. Older iOS keeps the WebView player.
- **Android:** `MediaCodec` decodes straight onto a `SurfaceView`.
- **JavaScript** keeps authentication, subscription, quality, control and fallback. It receives state changes and one statistics event a second.
- **The WebView player stays** as the first fallback. One-per-second snapshots stay as the last.

## Context

### What a frame goes through today

React Native's WebSocket already converts binary messages to Base64, so every frame makes two Base64 round trips, not one.

| #   | Where             | Work per frame                                                                               | Source                                  |
| --- | ----------------- | -------------------------------------------------------------------------------------------- | --------------------------------------- |
| 1   | Native socket     | Receive bytes, encode to Base64, post an event to JavaScript                                 | React Native `WebSocketModule`          |
| 2   | JavaScript thread | Decode Base64 (`base64-js`), parse the header                                                | `device-stream-socket.ts`               |
| 3   | JavaScript thread | Encode Base64 again with `btoa`, build a script string                                       | `playerFrameScript`                     |
| 4   | Process boundary  | `injectJavaScript` copies the script to the web process, which parses it                     | `use-device-video.ts`                   |
| 5   | Page main thread  | `atob`, byte loop, Annex B split, AVCC rebuild                                               | `PLAYER_JS`                             |
| 6   | WebCodecs         | Decode                                                                                       | `PLAYER_JS`                             |
| 7   | Page main thread  | Wait for `requestAnimationFrame`, `drawImage` onto a 2D canvas, then the web page compositor | `PLAYER_JS`                             |
| 8   | Process boundary  | Progress message every ten frames, and every second                                          | `FrameGate` in `device-live-session.ts` |

Steps 2 and 3 share a thread with the rest of the app. A 100 ms JavaScript task delays every frame behind it by 100 ms.

### Measurements

These numbers predate Phase 0, which measured phones. They come from an Apple M5 Max under heavy load (load average 17 to 25), so they show relative cost, not phone latency. [Phase 0](#phase-0-result) has the phone numbers.

The input was ten seconds of a synthetic scrolling list, encoded with capture-helper's own `VideoEncoderSetup.swift`: 498×1080 at 60 fps and 3 Mbps (`focus`), and 332×720 at 15 fps and 800 kbps (`grid`). The mean `focus` frame was 4,771 bytes and the mean keyframe 93,991 bytes. The unmodified player script ran in headless Chrome, with DevTools `Runtime.evaluate` standing in for `injectJavaScript`.

| Measurement                                           | `focus` p50 / p95 | `grid` p50 / p95 |
| ----------------------------------------------------- | ----------------- | ---------------- |
| Step 2, one delta, V8 interpreter only                | 0.31 / 0.57 ms    | not run          |
| Step 2, one 94 KB keyframe, V8 interpreter only       | 5.95 / 14.80 ms   | not run          |
| Step 3, all frames, V8 with JIT                       | 0.06 / 0.39 ms    | 0.11 / 0.48 ms   |
| Step 3, keyframes only, V8 with JIT                   | 2.53 / 2.64 ms    | 0.73 / 1.01 ms   |
| Step 5, synchronous page work                         | 0.10 / 0.20 ms    | 0.10 / 0.20 ms   |
| Steps 3 to 7, bytes in JavaScript to canvas draw      | 13.5 / 21.9 ms    | 32.3 / 67.0 ms   |
| Proposed: header skip, Annex B to AVCC, sample buffer | 0.006 / 0.023 ms  | 0.011 / 0.029 ms |
| Proposed: VideoToolbox decode                         | 0.76 / 6.4 ms     | 0.93 / 8.7 ms    |

The script text is 1.37 times the payload size. Hermes has no JIT, so the interpreter rows are the closer proxy for step 2, but they are still a proxy.

What the numbers say:

1. **Base64 arithmetic is not the main cost for an average frame.** Keyframes are the exception. The larger costs are thread and process hops, frame-callback waits and exposure to a busy JavaScript thread.
2. **The two-frame decode queue is fragile.** The page painted 106 of 600 `focus` frames. The harness never answered keyframe requests, so each time the queue passed two, the picture froze until the next scheduled keyframe. This count is not a frame rate, but it shows the price of dropping one compressed delta.
3. **Reorder metadata matters.** A test clip whose SPS did not declare zero reordering made WebCodecs hold about eight frames: 143 ms at 60 fps and 552 ms at 15 fps. Capture-helper's hardware encoder declares `max_num_reorder_frames = 0`. So did every SPS that Phase 0 captured, including scrcpy's on Android devices.
4. **The gateway compressed video for nothing.** `ws-limits.ts` sets deflate level 6 with threshold 0, and `deliverScreenFrame` did not opt out until the change that accepted this ADR. H.264 came out at 0.999 times its size for about 0.22 ms of CPU a frame.

## Wire contract

The phone does not receive the 18-byte header. That header is capture-helper's output to the node. There are three envelopes, all big-endian:

| Hop               | Magic  | Fixed bytes | Owner                                                |
| ----------------- | ------ | ----------- | ---------------------------------------------------- |
| Helper to node    | none   | 18          | `services/node/src/commands/screen-helper-v2.ts`     |
| Node to gateway   | `0xAE` | 21 + key    | `packages/protocol/src/transport/stream-frame-v2.ts` |
| Gateway to client | `0xDE` | 24          | `packages/protocol/src/transport/stream-frame-v2.ts` |

For reference, the helper's 18 bytes are `payloadLen:u32`, `flags:u8`, `windowIndex:u8`, `captureGen:u16`, `geomGen:u16`, `capturePtsUs:u64`.

The native parser reads only `StreamFrameV2`:

| Offset | Field          | Type  | Native use                                                                                                |
| ------ | -------------- | ----- | --------------------------------------------------------------------------------------------------------- |
| 0      | magic          | `u8`  | Not `0xDE`: ignore the message, as today                                                                  |
| 1      | flags          | `u8`  | bit 0 key, 1 discontinuity, 2 geometry trusted, 3 to 5 resource index, 6 catch-up, 7 focus tier           |
| 2      | `captureGen`   | `u16` | Copied to `painted`                                                                                       |
| 4      | `geomGen`      | `u16` | Copied to `painted`                                                                                       |
| 6      | `seq`          | `u16` | Counted for diagnostics only. TCP preserves order, and the gateway resumes a dropped viewer on a keyframe |
| 8      | width, height  | `u16` | Hint only. The decoder's cropped output size is authoritative                                             |
| 12     | `capturePtsUs` | `u64` | Frame identity and relative delay. Never compared with the phone's clock                                  |
| 20     | `payloadLen`   | `u32` | Must fit in the message. Bytes beyond it are ignored, as in `decodeStreamFrameV2`                         |
| 24     | payload        | bytes | One Annex B access unit                                                                                   |

A truncated `0xDE` message is a protocol error and ends the attempt. The wire format does not change.

### Annex B handling

Both parsers split on `00 00 01`, accept three- and four-byte start codes, strip trailing zero bytes, and bounds-check every read. They keep the last SPS and the last PPS of the access unit, as both current players do. Other NAL units stay in order.

- **iOS** writes each remaining NAL unit into one `CMBlockBuffer` behind a four-byte big-endian length. That is the only payload copy the module makes. SPS and PPS go to `CMVideoFormatDescriptionCreateFromH264ParameterSets` with `nalUnitHeaderLength: 4`, which replaces the hand-built `avcC` record.
- **Android needs no AVCC.** [MediaCodec takes `csd-0` (SPS) and `csd-1` (PPS) with `00 00 00 01` start codes][codec], and access units stay in Annex B. The payload is copied once, into the codec's input buffer, without the parameter sets: only the checked pair in `csd-0` and `csd-1` configures the codec.

The decoder is rebuilt only when a keyframe carries both parameter sets and either one changed. A coded size outside 2 to 8192 pixels is rejected.

## Native module contract

`farmslot-device-video` depends on `farmslot-websocket`, never the reverse. The socket module knows bytes and sinks, not video.

### Socket additions

```swift
public protocol SocketBinarySink: AnyObject {
  /// Called in order on the socket's queue. Must hand off and return.
  func receive(_ message: Data)
  func ended()
}
```

Android has the same interface with an OkHttp `ByteString`. Today iOS discards `.data` messages and Android does not override the binary `onMessage`, so ordinary gateway sockets behave as before.

```ts
export interface VideoSocket extends GatewaySocket {
  /** Names this socket to the native player. */
  readonly sourceId: number;
  /** App Transport Security refused the URL; only React Native's socket can reach it. */
  onblocked: (() => void) | null;
}

/** Null when this build has no native binary support. */
export function openVideoSocket(url: string): VideoSocket | null;
```

`openGatewaySocket` silently switches to React Native's socket when iOS refuses a cleartext URL. A video socket must not, because the native player would then wait on a socket that carries nothing. It reports `onblocked`, and the session starts over on the WebView path.

### Player

```ts
type NativePlayerEvents = {
  painted: (frame: PaintedFrame) => void;
  /** The picture is changing generation. Ignore touches until the next `painted`. */
  inputSuspended: () => void;
  progress: (stats: PlayerStats) => void; // once a second
  needKeyframe: () => void;
  decodeError: (error: { message: string; code: number }) => void;
  thermal: (state: 'nominal' | 'serious' | 'critical') => void;
};

interface PlayerStats {
  received: number;
  decoded: number;
  painted: number;
  dropped: number;
  /** New sources, and breaks in the gateway's numbering. */
  discontinuities: number;
  seqGaps: number;
  fps: number;
  decodeP95Ms: number;
  receiveToPresentP95Ms: number;
  /** Arrival minus capture time, above the lowest seen in this attempt. */
  networkDelayP95Ms: number;
}

declare class DeviceVideoPlayer extends SharedObject<NativePlayerEvents> {
  constructor(sourceId: number);
  /** Accept this resource's frames, starting with any that arrived early. */
  arm(resourceIndex: number): void;
}

interface DeviceVideoViewProps extends ViewProps {
  player: DeviceVideoPlayer | null;
}

/** Null in an older build, or when the contract version differs. */
export function deviceVideo(): { contractVersion: 1; supported: boolean } | null;
```

The player is an Expo `SharedObject`, so one attempt owns one decoder and `release()` ends it. Most events match today's `PlayerMessage` cases, and `DeviceLiveSession` stays the single state owner. `FrameGate` stays on the WebView path only, because the native path injects nothing.

### Attempt sequence

1. JavaScript opens the video socket, creates the player with its `sourceId`, then authenticates.
2. JavaScript sends `stream.subscribe` with `protocolVersion: 2`.
3. The first keyframe can arrive right behind the response, before JavaScript has read `resourceIndex`. The player **parks** frames until armed: the latest keyframe and what follows it, at most 4 MiB. On overflow it empties the park and asks for a keyframe once armed.
4. JavaScript calls `arm(resourceIndex)`. The player drops other resources' frames and decodes the rest.
5. Token refresh and `retier` requests use the same socket and never touch the decoder.

Text messages, including the gateway's farm broadcasts, still reach JavaScript as they do today.

## Decode and display

### Shared rules

- **One serial decode queue owns all decoder state.** The socket thread only appends to a bounded mailbox. View events are posted to that queue.
- **Every decoder has an epoch.** A callback from an older epoch is discarded.
- **Skip display, not decoding.** Compressed deltas depend on each other, so dropping one costs a keyframe round trip. When several decoded frames are ready for one refresh, only the newest stays on screen.
- **Backlog limit: eight frames** waiting or in the decoder, about 133 ms at 60 fps. Beyond it, the player drops unsubmitted deltas, waits for a keyframe and emits `needKeyframe`. Catch-up and parked frames are exempt from the count. So are live frames queued behind them until the last of them reaches the decoder: a source that cannot produce a keyframe answers each request with another replay, so dropping those frames would replay forever.
- **Byte limit: 8 MiB** for everything in the mailbox, with no exemption. Whole messages count, because a payload keeps its message in memory. The gateway's GOP cache is capped at 4 MiB.
- **A new keyframe discards** unsubmitted frames ahead of it.
- **No jitter buffer.** Control latency matters more than even pacing.

`FrameGate` allows 30 frames because it covers a process boundary with delayed acknowledgements. The native limit can be tighter because it reads the real queue.

### `painted` is a safety signal

Every touch names the `captureGen` and `geomGen` of the frame the operator saw, and the gateway refuses a stale one. Reporting `painted` early would let a tap aimed at the old picture carry the new generation. So:

- When a decoded frame has a new generation, trust flag or size, the player emits `inputSuspended` before showing it. `DeviceLiveSession` records that, the stage cancels any gesture against the last painted frame, and touches and typing stop.
- A touch already in flight still names the old generation, so the gateway refuses it.
- `painted` resumes input. It is emitted only after the platform confirms a frame of the new generation, as described below. A timer or a display tick is not confirmation.
- Without confirmation, input stays suspended. The player asks for a keyframe once a second, and after three tries it falls back to the WebView player.
- Width and height are the decoder's cropped output, not the header hint.
- The view centres the picture with the same contain rule as `pointerToVideoFraction`. `TouchLayer` keeps its layout and code.

### iOS

`AVSampleBufferDisplayLayer` can decode compressed samples itself. This design decodes first, for three reasons:

1. The layer does not say which frame it decoded or showed. The `painted` rule needs frame identity.
2. `VTDecompressionSession` returns a status per frame, so a bad frame is counted at once.
3. Late frames can be decoded for reference and never enqueued.

Details:

- Set `kVTDecompressionPropertyKey_RealTime`. Decode asynchronously and do not request temporal processing, so output follows decode order.
- Request IOSurface-backed NV12 video-range buffers, matching the capture format. Pixels are not copied on the CPU.
- Wrap each `CVPixelBuffer` in a sample buffer marked [`DisplayImmediately`][immediate] and set `videoGravity = .resizeAspect`.
- Enqueue through `sampleBufferRenderer`. The layer's own `enqueue` is deprecated from iOS 18.
- **Enqueue each decoded frame from the decode callback.** There is no `CADisplayLink`. Waiting for the next refresh was slower than the WebView in Phase 0. When several frames decode before one refresh, the layer shows the last one enqueued.
- **Use a new display layer for each such change.** Remove the old layer and add the new one in one `CATransaction`, so the old picture cannot outlive the switch. Emit `painted` when the new layer posts [`AVSampleBufferDisplayLayerReadyForDisplayDidChange`][ready] and `isReadyForDisplay` reads true. Do not observe the property with KVO, which never fired in Phase 0. The notification needs iOS 17.4, which sets the native minimum. Companion itself still supports iOS 16.4.
- When `requiresFlushToResumeDecoding` is set or the status is failed, flush, rebuild the session and wait for a keyframe.

### Android

- Run `MediaCodec` in asynchronous mode on one `HandlerThread`, configured with the view's `Surface`.
- Prefer a hardware decoder. Set `KEY_PRIORITY` to 0, and set `KEY_LOW_LATENCY` on API 30 and later when the codec reports `FEATURE_LowLatency`. Retry once without optional keys if configuration fails.
- Set `KEY_MAX_INPUT_SIZE` from the coded size. A larger access unit is a decode error, never a truncated write.
- When several output buffers are ready, release all but the newest with `render = false`.
- Confirm a new generation only with [`OnFrameRenderedListener`][rendered]. Android may delay or batch it, and before Android 14 may omit it. Any later frame of the same generation also confirms it.
- `SurfaceView` stretches its content, so size it to the contained rectangle. On a size change, hold the first new frame until `surfaceChanged` reports the new size, for at most 100 ms.
- **Detach before `surfaceDestroyed` returns.** Every call that renders to or changes the surface holds one lock. The callback takes that lock, marks the surface gone and moves the codec to a player-owned placeholder with `setOutputSurface`. If that has not finished in 500 ms, a watchdog thread releases the codec. The callback returns only after one of the two completes, because an epoch check cannot stop rendering already in progress. A codec that hangs in both calls would block the main thread, so the lifecycle tests inject that delay.

`SurfaceView` beats `TextureView` here because it skips an extra GPU copy and can use a hardware overlay. The label and touch layer still draw above it. It cannot follow arbitrary view transforms, which this screen does not use.

Phase 0 found `max_num_reorder_frames = 0` in every SPS, including scrcpy's. If a future encoder lacks it and the decoder holds frames, fix the source or rewrite the SPS in the node. Do not patch it on the phone.

## Recovery and lifecycle

| Event                                                            | Response                                                                                                                                                                   |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Start, backlog overflow or decoder rebuild                       | Drop deltas until a keyframe. Emit `needKeyframe` at most once a second, the gateway's own limit                                                                           |
| Discontinuity flag                                               | It arrives on a keyframe. Decode normally and count it                                                                                                                     |
| Source cannot produce a keyframe (passive Android)               | The gateway replays its cached GOP marked catch-up. Decode all of it. The normal newest-frame rule applies at each refresh, so no end marker or later live frame is needed |
| Decode error                                                     | Drop the decoder, emit `decodeError`, wait for a keyframe                                                                                                                  |
| Third decode error in 10 seconds                                 | End the native attempt and start the WebView player                                                                                                                        |
| Android transient codec error                                    | Retry once after 100 ms, then treat it as a decode error                                                                                                                   |
| Frames arrive but none is painted for 3 seconds after a keyframe | Treat it as a native player failure and start the WebView player                                                                                                           |
| Socket closes, or the first frame does not arrive in 20 seconds  | Snapshots. Another decoder would not help                                                                                                                                  |
| No frames after the first paint                                  | Normal for a static screen. Keep the picture and start no timer                                                                                                            |
| App becomes inactive, or the screen loses focus                  | As today: `DeviceLiveSession` closes the socket and releases control. Returning starts a new attempt                                                                       |
| App enters the background before JavaScript reacts               | Native code stops decoding on its own lifecycle callback. Errors caused by the suspension are not counted                                                                  |
| Thermal `serious` / Android `SEVERE`                             | Request `grid` through the existing `retier` call. If the effective tier is still `focus` after 5 seconds, use snapshots                                                   |
| Thermal `critical` / Android `CRITICAL` or worse                 | Snapshots, with the reason on the stage label                                                                                                                              |

JavaScript owns the thermal policy, because quality is already its decision. A request may not lower the delivered tier: another `focus` viewer or a recording can hold the shared encoder there. It removes the `grid` cap after 30 seconds at nominal. While a finger is down it waits, since a tier change restarts scrcpy and changes the generation under the gesture. Android thermal callbacks need API 29. Older versions report nominal.

### Fallback order

1. **Native.** Used when `deviceVideo()` returns contract version 1 and `supported`.
2. **WebView.** Used when native is missing, unsupported (including iOS before 17.4), blocked by App Transport Security, or failed to decode.
3. **Snapshot.** Used as today when the WebView also fails, the transport fails, or the gateway does not negotiate viewer protocol 2. An old node alone does not cause this, because the gateway lifts its v1 frames into `0xDE`.

Each attempt moves down only. The operator's existing retry action starts again at the top. The stage label names the player and the reason, so a silent fallback cannot look like native success.

## Phase 0 result

**Go**, on 2026-12-30. The full report is the Farmslot Drop `adr085-phase0-baseline-20261230`.

| Check                                       | WebView, p50 / p95 | Native, p50 / p95                                            |
| ------------------------------------------- | ------------------ | ------------------------------------------------------------ |
| Pixel, receive to display                   | 21.5 / 28.5 ms     | 9.9 / 12.8 ms                                                |
| Pixel, whole-phone CPU                      | baseline           | 52% lower                                                    |
| iPhone 12, receive to display               | 4.3 / 11.1 ms      | 3.4 / 3.8 ms enqueued on decode, 12.2 / 19.1 ms display link |
| iOS new-layer confirmation, KVO             | not applicable     | 0 of 20                                                      |
| iOS new-layer confirmation, by notification | not applicable     | 20 of 20, on the iPhone and the simulator                    |

All 8 captured SPS records declare `max_num_reorder_frames = 0`, so no source fix is needed.

The spike changed two iOS decisions, both amended in [iOS](#ios): frames are enqueued on decode instead of on a display link, and a new layer is confirmed by notification instead of KVO.

**Still open before Phase 3 turns the player on:** cellular and energy runs on a full Companion release build, and frame confirmation on a phone older than Android 14.

## Expected gains

These are estimates and release gates, not results.

| Measure                               | Today                                  | Expected with native             | Gate on Phase 0 phones              |
| ------------------------------------- | -------------------------------------- | -------------------------------- | ----------------------------------- |
| Base64 conversions a frame            | 4                                      | 0                                | 0                                   |
| JavaScript events for video           | One a frame, plus progress             | One a second, plus state changes | Verified by counter                 |
| Median latency, receive to display    | 13.5 ms to canvas draw on the test Mac | 5 to 20 ms lower on a phone      | Lower than WebView, and p95 ≤ 34 ms |
| Delay from a 100 ms JavaScript task   | About 100 ms                           | None for video                   | No missed refresh from the stall    |
| CPU, app plus web process, at `focus` | Not measured on a phone                | About half                       | At least 30% lower                  |

The latency estimate removes the injection hop and one web compositor pass, and keeps the wait for a display refresh. The CPU estimate has the weakest basis, which is why its gate is lower than the estimate.

End-to-end latency also includes capture, encoding and the network. This change improves none of those.

### The next ceiling is TCP

WebSocket runs on TCP, so one lost packet holds back every later frame until it is resent, for at least a round trip. On lossy cellular that wait can exceed everything saved here, and no decoder can fix it.

Queued data makes it worse. The gateway starts dropping a viewer's frames above 64 KiB for `focus`, which is about 175 ms at 3 Mbps. `ws.bufferedAmount` does not count what the kernel has already accepted.

`networkDelayP95Ms` separates this from decode time. If it dominates on cellular after `0.20.0`, a later ADR should compare WebRTC with QUIC datagrams. Neither is in scope here.

## Rollout

**Phase 0: baseline and spike.** Done; see [Phase 0 result](#phase-0-result). Measure the current player in a release build on one iPhone and one Android phone, on LAN and cellular. Record p50 and p95 latency, CPU, energy and frame rate over 60 seconds at each tier. Capture the SPS from a simulator, an emulator and a physical Android device. Prove the layer switch and its ready signal on an iPhone and the simulator, and frame confirmation on Android before and after 14. Stop here if the baseline shows no worthwhile gain.

**Phase 1: transport.** Add the binary sink and `openVideoSocket`. The gateway half is done: `0xDE` and `0xDF` frames go out with `{ compress: false }`. It matters here because `farmslot-websocket` negotiates compression on iOS, where the current video socket has none.

**Phase 2: players.** Build iOS and Android behind the same contract, off by default. Pass every test below.

**Phase 3: release `0.20.0`.** Turn native on by default if the gates pass, including the open Phase 0 checks: release-build cellular and energy, and confirmation before Android 14. One JavaScript constant selects the player. Companion's `runtimeVersion` equals its app version, so an over-the-air update to `0.20.0` can switch everyone back to the WebView without a store release.

**Phase 4: cleanup.** After one release with no unexplained native fallback, decide separately whether to delete the WebView player. iOS cleartext gateways still depend on it.

The implementation is one PR unless Arthur asks for a split.

## Test plan

| Layer            | Proof                                                                                                                                                                                                                                                                                                 |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Parsers          | Swift and Kotlin read golden `0xDE` vectors generated by `encodeStreamFrameV2`. Cases: every flag, truncation, trailing bytes, both start codes, missing PPS, zero-length NAL, oversize SPS. Add a time-boxed fuzz run                                                                                |
| Decoder          | Decode recorded clips from capture-helper and scrcpy on a simulator, emulator and phone. Compare frame count and final size. Include rotation, corrupt delta, and corrupt keyframe                                                                                                                    |
| Admission race   | A scripted gateway sends the keyframe in the same write as the subscribe response, 100 times. Every attempt must paint without a keyframe request                                                                                                                                                     |
| Backpressure     | Pause the decode queue for 100 ms: no dropped frames and no keyframe request. Pause for 2 seconds: memory stays under the byte limit, one request goes out, and video resumes                                                                                                                         |
| JavaScript stall | Block the JavaScript thread for 500 ms during `focus` video. Native `painted` keeps counting                                                                                                                                                                                                          |
| Touch safety     | Rotate during a drag, and separately withhold the display confirmation. Input must stay suspended in the second case. No accepted input may carry a generation newer than the displayed frame. Compare tap positions with the WebView player at all four corners, within one device pixel of rounding |
| Lifecycle        | Background, lock, Control Center, call, split view and 50 open/close cycles. No leaked decoder, socket or thread. Leave a static screen for 60 seconds: no fallback. Delay the codec during `surfaceDestroyed`                                                                                        |
| Fallback         | Force each row in the fallback order and check the stage label                                                                                                                                                                                                                                        |
| Thermal          | Inject native thermal states in a debug build. Check the cap, the snapshot fallback while a second viewer holds `focus`, the 30-second recovery and the gesture delay                                                                                                                                 |
| Performance      | Repeat Phase 0 on the same phones, build type and network. Report both players side by side                                                                                                                                                                                                           |

The device recipe keeps using `device-player`, `device-touch-layer` and `device-stage-label`. Each new recipe step must be seen failing once with its feature broken.

## Alternatives considered

| Option                                               | Why not                                                                                                                                                       |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keep the WebView and pass binary another way         | A page-owned WebSocket avoids injection, but puts a gateway credential and network access in a page that today has neither. The canvas and extra process stay |
| Native decoder fed from JavaScript with `Uint8Array` | Removes Base64 but leaves every frame waiting on the JavaScript thread                                                                                        |
| Compressed samples straight into the display layer   | Less code, but no per-frame decode status or display identity. That weakens the stale-touch rule                                                              |
| `expo-video` or `AVPlayer`                           | Built for files and HLS, with buffering that hurts live control. Neither accepts our frames                                                                   |
| WebRTC now                                           | Addresses packet loss, but adds a large native dependency, signalling and gateway media handling. Revisit with cellular data                                  |
| Put the player inside `farmslot-websocket`           | Avoids one `package.json` entry, but loads the main gateway socket's module with codec code                                                                   |

## Consequences

**Positive.** Video no longer competes with app JavaScript. Backpressure uses the decoder's real queue. Decode failures have codes, and network delay is visible separately.

**Negative.** Farmslot owns two platform decoders and their lifecycle bugs. Two parsers must match the TypeScript codec, which the golden vectors enforce. Three playback modes exist until the cleanup decision. Changes to native code need a store release.

**Security.** Native code now parses gateway bytes that a sandboxed page used to parse. Swift and Kotlin bounds checks, size limits and fuzzing cover the parsers. The platform decoders run on the same kind of input as today. The credential stays in the `auth.connect` message, and the player never sees it.

## Approval

Arthur approved these on 2026-12-30:

1. **The local native module.** `farmslot-device-video` is a local Expo module, added to Companion as a `link:` entry. It uses platform frameworks only. The approval covers no other native dependency.
2. **iOS 17.4 as the native player's minimum.** Earlier versions keep the WebView player, because they cannot confirm that a new picture is ready.
3. **Phase 0 as a kill gate.** The phone baseline comes before any player code ships. If it shows no worthwhile gain, the project stops there. It passed.
4. **The two iOS amendments after Phase 0.** Enqueue on decode, and confirm a new layer by notification.

Arthur approved three details from building Phase 2 on the same day:

5. **Live frames queued behind a replay are exempt from the backlog count**, not only the replay itself. The 8 MiB byte limit still bounds them.
6. **`PlayerStats` also reports `discontinuities` and `seqGaps`.**
7. **Android's codec gets access units without their in-band parameter sets.**

[codec]: https://developer.android.com/reference/android/media/MediaCodec
[rendered]: https://developer.android.com/reference/android/media/MediaCodec.OnFrameRenderedListener
[ready]: https://developer.apple.com/documentation/avfoundation/avsamplebufferdisplaylayerreadyfordisplaydidchangenotification
[immediate]: https://developer.apple.com/documentation/coremedia/kcmsampleattachmentkey_displayimmediately
