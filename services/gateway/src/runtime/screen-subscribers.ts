// screen-subscribers.ts — Per-viewer screen-stream delivery (ADR-081 §3.4).
// One record per (browser socket, screen session): late-join keyframe gating, Hop 3
// backpressure (a slow viewer drops only its own frames), and the v1 0xDF / v2 0xDE envelope.

import {
  encodeStreamFrameV2,
  type ScreenStreamTier,
  type StreamFrameV2Header,
} from '@farmslot/protocol';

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
  send(data: Uint8Array): void;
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
}

export interface ScreenSubscriberHooks {
  /** Tier of the stream the session actually carries (sizes the Hop 3 ceiling). */
  streamTier(): ScreenStreamTier;
  /** Ask the capture owner for a fresh keyframe (coalesced by the session). */
  requestKeyframe(reason: string): void;
}

export interface ScreenSubscriberInit {
  ws: ScreenSocket;
  resourceIndex: number;
  protocolVersion: 1 | 2;
  requestedTier: ScreenStreamTier;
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
  sub.ws.send(encodeForSubscriber(sub, outgoing));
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

/** Per-session keyframe request coalescer: the first request fires at once (fast TTFF), requests
 *  inside the window after it merge into one trailing request. */
export class KeyframeRequestCoalescer {
  private lastSentAt = Number.NEGATIVE_INFINITY;
  private trailing: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly send: () => void,
    private readonly windowMs = 30,
    private readonly now: () => number = () => performance.now(),
  ) {}

  request(): void {
    if (this.trailing) return;
    const wait = this.lastSentAt + this.windowMs - this.now();
    if (wait <= 0) {
      this.fire();
      return;
    }
    this.trailing = setTimeout(() => {
      this.trailing = null;
      this.fire();
    }, wait);
    this.trailing.unref?.();
  }

  dispose(): void {
    if (this.trailing) clearTimeout(this.trailing);
    this.trailing = null;
  }

  private fire(): void {
    this.lastSentAt = this.now();
    this.send();
  }
}
