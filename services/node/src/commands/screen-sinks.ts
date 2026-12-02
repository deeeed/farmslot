import type { CaptureSink, RecordingSink, SinkStats, StreamSink } from './screen-types.js';

export function createSinkStats(): SinkStats {
  return { frames: 0, bytes: 0, droppedFrames: 0 };
}

export function buildStreamSink(
  key: string,
  slotId: string,
  onFrame: (frame: Buffer) => void,
  frameKey = slotId,
): StreamSink {
  return {
    key,
    sinkType: 'stream',
    slotId,
    frameKey,
    onFrame,
    stats: createSinkStats(),
  };
}

export function trackSinkFrame(sink: CaptureSink, bytes: number): void {
  sink.stats.frames += 1;
  sink.stats.bytes += bytes;
}

export function logRecordingDegrade(sink: RecordingSink, reason: string): void {
  console.warn(
    `[screen] record-degraded id=${sink.recordingId} fifo=${sink.fifoPath} reason=${reason} frames=${sink.stats.frames} bytes=${sink.stats.bytes} dropped=${sink.stats.droppedFrames} queueBytes=${sink.queueBytes}`,
  );
}

export function clearRecordingTick(sink: RecordingSink): void {
  if (!sink.tickTimer) return;
  clearInterval(sink.tickTimer);
  sink.tickTimer = null;
}

export function cleanupSink(sink: CaptureSink): void {
  if (sink.sinkType !== 'record') return;
  clearRecordingTick(sink);
  sink.queue.length = 0;
  sink.queueBytes = 0;
  try {
    sink.writer.destroy();
  } catch {
    /* ignore */
  }
}

function flushRecordingSink(sink: RecordingSink): void {
  while (!sink.backpressured && !sink.writer.destroyed && sink.queue.length > 0) {
    const chunk = sink.queue.shift()!;
    sink.queueBytes -= chunk.length;
    const ok = sink.writer.write(chunk);
    if (!ok) {
      sink.backpressured = true;
      sink.writer.once('drain', () => {
        sink.backpressured = false;
        flushRecordingSink(sink);
      });
      return;
    }
  }
}

function failRecordingSink(sink: RecordingSink, reason: string): void {
  if (sink.droppedDueToBackpressure) return;
  sink.droppedDueToBackpressure = true;
  clearRecordingTick(sink);
  logRecordingDegrade(sink, reason);
  try {
    sink.writer.destroy();
  } catch {
    /* ignore */
  }
}

function pushRecordingChunk(sink: RecordingSink, chunk: Buffer): void {
  if (sink.droppedDueToBackpressure || sink.writer.destroyed) return;
  sink.lastWriteAtMs = Date.now();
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
  const ok = sink.writer.write(chunk);
  if (!ok) {
    sink.backpressured = true;
    sink.writer.once('drain', () => {
      sink.backpressured = false;
      flushRecordingSink(sink);
    });
  }
}

function ensureRecordingTick(sink: RecordingSink): void {
  if (sink.tickTimer) return;
  sink.tickTimer = setInterval(() => {
    if (sink.droppedDueToBackpressure || sink.writer.destroyed || !sink.latestChunk) return;
    const now = Date.now();
    if (sink.lastWriteAtMs !== 0 && now - sink.lastWriteAtMs < sink.minFrameIntervalMs) return;
    pushRecordingChunk(sink, sink.latestChunk);
  }, sink.minFrameIntervalMs);
}

export function updateRecordingFrame(sink: RecordingSink, payload: Uint8Array): void {
  sink.latestChunk = Buffer.from(payload);
  ensureRecordingTick(sink);
  if (sink.lastWriteAtMs === 0) {
    pushRecordingChunk(sink, sink.latestChunk);
  }
}
