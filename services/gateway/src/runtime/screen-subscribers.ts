// screen-subscribers.ts — Per-viewer screen-stream delivery (ADR-081 §3.4).
// One record per (browser socket, screen session): late-join keyframe gating, Hop 3
// backpressure (a slow viewer drops only its own frames), and the v1 0xDF / v2 0xDE envelope.

import {
  encodeStreamFrameV2,
  type ScreenStreamTier,
  type StreamFrameV2Header,
  type StreamTierChangedPayload,
} from '@farmslot/protocol';

import { UNCOMPRESSED } from '../server/wire-secrets.js';

export const WS_OPEN = 1;
/** Hop 3 ceiling on `ws.bufferedAmount`, sized by the bitrate of the stream the viewer receives. */
export const HOP3_CEILING_BYTES: Readonly<Record<ScreenStreamTier, number>> = {
  grid: 32 * 1024,
  focus: 64 * 1024,
};
const CONGESTION_POLL_MS = 50;
/** Browser-initiated `stream.requestIdr` budget per (socket, session). */
export const BROWSER_IDR_MIN_INTERVAL_MS = 1_000;

/** The socket surface delivery needs; `ws.WebSocket` satisfies it. */
export interface ScreenSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: Uint8Array, options?: { compress?: boolean }): void;
}

/** One encoded access unit with the v2 header fields (v1 node frames are lifted by the session). */
export interface ScreenFrame extends StreamFrameV2Header {
  payload: Uint8Array;
}

export type ScreenFrameHandler = (frame: ScreenFrame) => void;

export interface ScreenSubscriber {
  handler: ScreenFrameHandler;
  ws: ScreenSocket;
  resourceIndex: number;
  protocolVersion: 1 | 2;
  requestedTier: ScreenStreamTier;
  /** Tier admitted for this viewer after the per-socket focus cap. */
  effectiveTier: ScreenStreamTier;
  /** Deltas are dropped until the next keyframe (late join, Hop 3 recovery). */
  awaitingKeyframe: boolean;
  /** The `stream.subscribe` response was sent; frames may flow from now on. */
  admitted: boolean;
  congested: boolean;
  startMs: number;
  lastBrowserIdrAt: number;
  droppedFrames: number;
  drainTimer: ReturnType<typeof setInterval> | null;
  /** Emits `stream.tierChanged` to this viewer's socket. */
  notifyTierChanged?: (payload: StreamTierChangedPayload) => void;
}

export interface ScreenSubscriberHooks {
  /** Tier of the stream the session actually carries (sizes the Hop 3 ceiling). */
  streamTier(): ScreenStreamTier;
  /** Give this viewer a fresh decodable start: a coalesced IDR, or a cached-GOP replay when the
   *  source cannot produce one on demand. */
  requestKeyframe(reason: string): void;
}

export interface ScreenSubscriberInit {
  ws: ScreenSocket;
  resourceIndex: number;
  protocolVersion: 1 | 2;
  requestedTier: ScreenStreamTier;
  notifyTierChanged?: (payload: StreamTierChangedPayload) => void;
}

export function createScreenSubscriber(
  init: ScreenSubscriberInit,
  hooks: ScreenSubscriberHooks,
): ScreenSubscriber {
  const sub: ScreenSubscriber = {
    ...init,
    handler: (frame) => deliverScreenFrame(sub, frame, hooks),
    effectiveTier: init.requestedTier,
    awaitingKeyframe: true,
    admitted: false,
    congested: false,
    startMs: Date.now(),
    lastBrowserIdrAt: Number.NEGATIVE_INFINITY,
    droppedFrames: 0,
    drainTimer: null,
  };
  return sub;
}

function ceilingFor(hooks: ScreenSubscriberHooks): number {
  return HOP3_CEILING_BYTES[hooks.streamTier()];
}

function stopDrainWatch(sub: ScreenSubscriber): void {
  if (sub.drainTimer) clearInterval(sub.drainTimer);
  sub.drainTimer = null;
}

/** Leaves congestion once the socket drained below half its ceiling: one IDR, then keyframe gate. */
function recoverIfDrained(sub: ScreenSubscriber, hooks: ScreenSubscriberHooks): boolean {
  if (sub.ws.readyState !== WS_OPEN) {
    stopDrainWatch(sub);
    return false;
  }
  if (sub.ws.bufferedAmount >= ceilingFor(hooks) / 2) return false;
  stopDrainWatch(sub);
  sub.congested = false;
  sub.awaitingKeyframe = true;
  hooks.requestKeyframe('hop3-drained');
  return true;
}

function enterCongestion(sub: ScreenSubscriber, hooks: ScreenSubscriberHooks): void {
  sub.congested = true;
  sub.awaitingKeyframe = true;
  if (sub.drainTimer) return;
  // A static screen sends no frames that could notice the drain, so watch the socket while congested.
  sub.drainTimer = setInterval(() => recoverIfDrained(sub, hooks), CONGESTION_POLL_MS);
  sub.drainTimer.unref?.();
}

export function deliverScreenFrame(
  sub: ScreenSubscriber,
  frame: ScreenFrame,
  hooks: ScreenSubscriberHooks,
): void {
  if (!sub.admitted || sub.ws.readyState !== WS_OPEN) return;
  if (sub.congested && !recoverIfDrained(sub, hooks)) {
    sub.droppedFrames++;
    return;
  }
  if (sub.ws.bufferedAmount > ceilingFor(hooks)) {
    enterCongestion(sub, hooks);
    sub.droppedFrames++;
    return;
  }
  let outgoing = frame;
  if (sub.awaitingKeyframe) {
    if (!frame.keyFrame) {
      sub.droppedFrames++;
      return;
    }
    sub.awaitingKeyframe = false;
    if (sub.droppedFrames > 0) outgoing = { ...frame, discontinuity: true };
  }
  // H.264 is already entropy coded: deflating it costs CPU per frame and saves no bytes.
  sub.ws.send(encodeForSubscriber(sub, outgoing), UNCOMPRESSED);
}

export function disposeScreenSubscriber(sub: ScreenSubscriber): void {
  stopDrainWatch(sub);
}

/** Admit frames after the response left the socket; the caller requests the late-join IDR. */
export function admitScreenSubscriber(sub: ScreenSubscriber): void {
  sub.admitted = true;
  sub.awaitingKeyframe = true;
}

const LEGACY_HEADER_SIZE = 14;
const LEGACY_MAGIC = 0xdf;

/** v1 gateway -> browser envelope, byte-identical to the pre-ADR-081 encoder:
 *  `[0xDF][flags: bit0 key, bits1..3 resIdx][w:u16][h:u16][tsMs:u32][len:u32][payload]`. */
export function encodeLegacyBrowserFrame(
  payload: Uint8Array,
  keyFrame: boolean,
  width: number,
  height: number,
  timestampMs: number,
  resourceIndex: number,
): Uint8Array {
  const out = new Uint8Array(LEGACY_HEADER_SIZE + payload.length);
  const view = new DataView(out.buffer);
  view.setUint8(0, LEGACY_MAGIC);
  view.setUint8(1, (keyFrame ? 1 : 0) | ((resourceIndex & 0x7) << 1));
  view.setUint16(2, width);
  view.setUint16(4, height);
  view.setUint32(6, timestampMs);
  view.setUint32(10, payload.length);
  out.set(payload, LEGACY_HEADER_SIZE);
  return out;
}

export function encodeForSubscriber(
  sub: ScreenSubscriber,
  frame: ScreenFrame,
  nowMs = Date.now(),
): Uint8Array {
  if (sub.protocolVersion === 2) {
    return encodeStreamFrameV2({ ...frame, resourceIndex: sub.resourceIndex });
  }
  return encodeLegacyBrowserFrame(
    frame.payload,
    frame.keyFrame,
    frame.width,
    frame.height,
    nowMs - sub.startMs,
    sub.resourceIndex,
  );
}

/** Runs `fn` after `ms` and returns a cancel function (injectable so tests tick a fake clock). */
export type ScheduleFn = (fn: () => void, ms: number) => () => void;

const realSchedule: ScheduleFn = (fn, ms) => {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

/** Per-session keyframe request coalescer: the first request fires at once (fast TTFF), requests
 *  inside the window after it merge into one trailing request. */
export class KeyframeRequestCoalescer {
  private lastSentAt = Number.NEGATIVE_INFINITY;
  private cancelTrailing: (() => void) | null = null;

  constructor(
    private readonly send: () => void,
    private readonly windowMs = 30,
    // Date.now (not performance.now) so tests can drive it with node:test mock timers.
    private readonly now: () => number = () => Date.now(),
    private readonly schedule: ScheduleFn = realSchedule,
  ) {}

  request(): void {
    if (this.cancelTrailing) return;
    const wait = this.lastSentAt + this.windowMs - this.now();
    if (wait <= 0) {
      this.fire();
      return;
    }
    this.cancelTrailing = this.schedule(() => {
      this.cancelTrailing = null;
      this.fire();
    }, wait);
  }

  dispose(): void {
    this.cancelTrailing?.();
    this.cancelTrailing = null;
  }

  private fire(): void {
    this.lastSentAt = this.now();
    this.send();
  }
}
