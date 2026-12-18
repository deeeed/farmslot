// screen-sinks.ts — per-consumer frame emission for one capture source.
// Stream sinks: 0xAE (v2) or 0xAF (v1) envelopes with Hop 2 backpressure (ADR-081 §3.4).
// Recording sinks: every complete access unit from the first keyframe, written in order.

import { encodeNodeFrame } from '@farmslot/capabilities/screen-frame';
import { encodeNodeFrameV2, type ScreenStreamTier } from '@farmslot/protocol';

import type {
  CaptureSink,
  FrameSource,
  IdrClock,
  IdrRequestKind,
  IdrThrottle,
  ProbeSink,
  RecordingSink,
  SinkStats,
  SourceFrame,
  StreamSink,
  StreamTransport,
} from './screen-types.js';

/** Hop 2 ceiling: above this many queued WS bytes a P-frame starts a drop-until-keyframe. */
export const HOP2_MAX_BUFFERED_BYTES = 256 * 1024;
/** Explicit IDR requests per source are merged into at most one per window. */
export const IDR_EXPLICIT_WINDOW_MS = 100;
/** Congestion-triggered IDR requests per source. */
export const IDR_CONGESTION_WINDOW_MS = 1_000;
export const RECORDING_MAX_QUEUE_BYTES = 4 * 1024 * 1024;

export function createSinkStats(): SinkStats {
  return { frames: 0, bytes: 0, droppedFrames: 0 };
}

export function buildStreamSink(params: {
  key: string;
  slotId: string;
  frameKey: string;
  wireVersion: 1 | 2;
  requestedTier: ScreenStreamTier;
  transport: StreamTransport;
  targetSignature: string;
}): StreamSink {
  return {
    ...params,
    sinkType: 'stream',
    seq: 0,
    // A joining consumer never sees deltas that reference frames it never got.
    awaitingKeyframe: true,
    pendingDiscontinuity: false,
    stats: createSinkStats(),
  };
}

function trackSinkFrame(sink: CaptureSink, bytes: number): void {
  sink.stats.frames += 1;
  sink.stats.bytes += bytes;
}

// --- IDR coalescing (per source) ---

export const systemIdrClock: IdrClock = {
  now: () => Date.now(),
  schedule: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

export function createIdrThrottle(clock: IdrClock = systemIdrClock): IdrThrottle {
  return {
    clock,
    lastSentAtMs: Number.NEGATIVE_INFINITY,
    lastCongestionAtMs: Number.NEGATIVE_INFINITY,
    trailing: null,
    trailingDueAtMs: 0,
    trailingCongestion: false,
  };
}

export function clearIdrThrottle(throttle: IdrThrottle): void {
  throttle.trailing?.();
  throttle.trailing = null;
  throttle.trailingCongestion = false;
}

/** Explicit requests: at most one per 100 ms. Congestion requests: at most one per 1000 ms.
 *  A request inside its window is merged into one trailing request, never dropped, so a
 *  consumer that is still awaiting a keyframe always gets one. */
export function requestCoalescedIdr(
  throttle: IdrThrottle,
  kind: IdrRequestKind,
  send: () => void,
): void {
  const nowMs = throttle.clock.now();
  const congestion = kind === 'congestion';
  const dueAtMs = Math.max(
    throttle.lastSentAtMs + IDR_EXPLICIT_WINDOW_MS,
    congestion ? throttle.lastCongestionAtMs + IDR_CONGESTION_WINDOW_MS : Number.NEGATIVE_INFINITY,
  );
  throttle.trailingCongestion ||= congestion;
  if (throttle.trailing) {
    if (throttle.trailingDueAtMs <= dueAtMs) return;
    throttle.trailing();
    throttle.trailing = null;
  }
  const fire = (atMs: number) => {
    throttle.trailing = null;
    throttle.lastSentAtMs = atMs;
    if (throttle.trailingCongestion) throttle.lastCongestionAtMs = atMs;
    throttle.trailingCongestion = false;
    send();
  };
  if (dueAtMs <= nowMs) {
    fire(nowMs);
    return;
  }
  throttle.trailingDueAtMs = dueAtMs;
  throttle.trailing = throttle.clock.schedule(() => fire(throttle.clock.now()), dueAtMs - nowMs);
}

// --- emission ---

export function emitSourceFrame(
  source: FrameSource,
  sinks: Iterable<CaptureSink>,
  frame: SourceFrame,
): void {
  for (const sink of sinks) {
    if (sink.sinkType === 'stream') emitStreamFrame(source, sink, frame);
    else if (sink.sinkType === 'probe') emitProbeFrame(sink, frame);
    else writeRecordingFrame(sink, frame);
  }
}

function emitProbeFrame(sink: ProbeSink, frame: SourceFrame): void {
  sink.lastFrameAtMs = Date.now();
  trackSinkFrame(sink, frame.payload.length);
}

/** Hop 2: a congested consumer drops deltas until a keyframe (flagged discontinuous) and
 *  asks the source for a coalesced IDR. Healthy siblings are unaffected. */
function emitStreamFrame(source: FrameSource, sink: StreamSink, frame: SourceFrame): void {
  if (!frame.keyFrame) {
    if (!sink.awaitingKeyframe && sink.transport.bufferedAmount() > HOP2_MAX_BUFFERED_BYTES) {
      sink.awaitingKeyframe = true;
      sink.pendingDiscontinuity = true;
      source.requestIdr('congestion');
    }
    if (sink.awaitingKeyframe) {
      sink.stats.droppedFrames += 1;
      return;
    }
  }
  const discontinuity = frame.discontinuity || (frame.keyFrame && sink.pendingDiscontinuity);
  if (frame.keyFrame) {
    sink.awaitingKeyframe = false;
    sink.pendingDiscontinuity = false;
  }
  const encoded =
    sink.wireVersion === 2
      ? encodeNodeFrameV2({
          frameKey: sink.frameKey,
          payload: frame.payload,
          keyFrame: frame.keyFrame,
          discontinuity,
          geometryTrusted: source.geometryTrusted,
          focusTier: source.effectiveTier === 'focus',
          captureGen: source.captureGen,
          geomGen: source.geomGen,
          seq: sink.seq,
          width: source.width,
          height: source.height,
          capturePtsUs: frame.ptsUs,
        })
      : encodeNodeFrame(sink.frameKey, frame.payload, frame.keyFrame, source.width, source.height);
  sink.seq = (sink.seq + 1) & 0xffff;
  trackSinkFrame(sink, encoded.length);
  sink.transport.send(encoded);
}

// --- recording ---

export function logRecordingDegrade(sink: RecordingSink, reason: string): void {
  console.warn(
    `[screen] record-degraded id=${sink.recordingId} fifo=${sink.fifoPath} reason=${reason} frames=${sink.stats.frames} bytes=${sink.stats.bytes} dropped=${sink.stats.droppedFrames} queueBytes=${sink.queueBytes}`,
  );
}

export function cleanupSink(sink: CaptureSink): void {
  if (sink.sinkType !== 'record' || sink.writer.destroyed) return;
  // Clean stop: hand every queued access unit to the writer before closing the file.
  for (const chunk of sink.queue.splice(0)) sink.writer.write(chunk);
  sink.queueBytes = 0;
  sink.writer.end();
}

function waitForDrain(sink: RecordingSink): void {
  sink.backpressured = true;
  sink.writer.once('drain', () => {
    sink.backpressured = false;
    flushRecordingSink(sink);
  });
}

function flushRecordingSink(sink: RecordingSink): void {
  while (!sink.backpressured && !sink.writer.destroyed && sink.queue.length > 0) {
    const chunk = sink.queue.shift()!;
    sink.queueBytes -= chunk.length;
    if (!sink.writer.write(chunk)) waitForDrain(sink);
  }
}

/** A recording that cannot keep up stops visibly instead of writing a file with holes. */
export function failRecordingSink(sink: RecordingSink, reason: string): void {
  if (sink.failure) return;
  sink.failure = reason;
  sink.queue.length = 0;
  sink.queueBytes = 0;
  logRecordingDegrade(sink, reason);
  sink.writer.destroy();
}

function writeRecordingFrame(sink: RecordingSink, frame: SourceFrame): void {
  if (sink.failure || sink.writer.destroyed) return;
  if (sink.awaitingKeyframe) {
    if (!frame.keyFrame) return;
    sink.awaitingKeyframe = false;
  }
  const chunk = Buffer.from(frame.payload);
  trackSinkFrame(sink, chunk.length);
  if (sink.backpressured) {
    if (sink.queueBytes + chunk.length > sink.maxQueueBytes) {
      sink.stats.droppedFrames += 1;
      failRecordingSink(sink, `record queue exceeded ${sink.maxQueueBytes} bytes`);
      return;
    }
    sink.queue.push(chunk);
    sink.queueBytes += chunk.length;
    return;
  }
  if (!sink.writer.write(chunk)) waitForDrain(sink);
}
