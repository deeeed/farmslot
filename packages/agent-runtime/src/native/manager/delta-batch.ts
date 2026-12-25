// Streamed deltas are journaled in batches: every journal write waits for the disk.
import type { NativeEventInput } from '../types.js';

import type { SessionRecord } from './types.js';

/**
 * How long a delta can wait after the previous delta write. A stream emitting every ~50 ms is
 * never held, so live delivery stays as smooth as the runner's own output.
 */
export const DELTA_BATCH_MS = 32;
/** Held text that is written at once. */
export const DELTA_BATCH_BYTES = 16 * 1024;

interface HeldDelta {
  event: NativeEventInput;
  /** Which stream it continues: the encoded event without its text and duration. */
  stream: string;
  bytes: number;
  timer: ReturnType<typeof setTimeout>;
  write: (event: NativeEventInput) => void;
}

const heldDeltas = new Map<SessionRecord, HeldDelta>();
const lastWrites = new WeakMap<SessionRecord, number>();
/** A write that failed on its timer, thrown to the session's next writer instead of to nobody. */
const failures = new WeakMap<SessionRecord, { error: unknown }>();

function deltaField(event: NativeEventInput): 'text' | 'chunk' | undefined {
  if (event.type === 'text.delta' || event.type === 'thinking.delta') return 'text';
  return event.type === 'tool.output.delta' ? 'chunk' : undefined;
}

/** Write what is held for a session now. Everything else it journals or reads comes after it. */
export function flushDeltas(record: SessionRecord): void {
  const failure = failures.get(record);
  if (failure) {
    failures.delete(record);
    throw failure.error;
  }
  const held = heldDeltas.get(record);
  if (!held) return;
  clearTimeout(held.timer);
  heldDeltas.delete(record);
  lastWrites.set(record, performance.now());
  held.write(held.event);
}

function flushOnTimer(record: SessionRecord): void {
  try {
    flushDeltas(record);
  } catch (error) {
    failures.set(record, { error });
  }
}

/** Write every held delta before the host exits. One session's failure does not lose another's. */
export function flushAllDeltas(): void {
  const errors: unknown[] = [];
  for (const record of [...heldDeltas.keys()]) {
    try {
      flushDeltas(record);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Streamed text could not be journaled');
}

/**
 * The supervisor stops the host with SIGTERM. Held text is journaled first; the signal then ends
 * the process as it would have.
 */
export function flushDeltasOnStop(): void {
  process.once('SIGTERM', () => {
    try {
      flushAllDeltas();
    } catch (error) {
      process.stderr.write(`Native host stop lost streamed text: ${String(error)}\n`);
    } finally {
      process.kill(process.pid, 'SIGTERM');
    }
  });
}

/**
 * Hold a delta that follows another within `DELTA_BATCH_MS`, merged with the ones of its stream.
 * `false` leaves the event to the caller: not a delta, or the first one in a while.
 */
export function holdDelta(
  record: SessionRecord,
  event: NativeEventInput,
  write: (event: NativeEventInput) => void,
): boolean {
  const field = deltaField(event);
  const text = field && event[field];
  if (!text) return false;
  const stream = JSON.stringify({ ...event, [field]: undefined, durationMs: undefined });
  const held = heldDeltas.get(record);
  if (held?.stream === stream) {
    const durationMs = event.durationMs ?? held.event.durationMs;
    held.event = {
      ...event,
      [field]: `${held.event[field]}${text}`,
      ...(durationMs === undefined ? {} : { durationMs }),
    };
    held.bytes += Buffer.byteLength(text);
    if (held.bytes >= DELTA_BATCH_BYTES) flushDeltas(record);
    return true;
  }
  flushDeltas(record);
  const now = performance.now();
  const wait = (lastWrites.get(record) ?? -Infinity) + DELTA_BATCH_MS - now;
  const bytes = Buffer.byteLength(text);
  if (wait <= 0 || bytes >= DELTA_BATCH_BYTES) {
    lastWrites.set(record, now);
    return false;
  }
  const timer = setTimeout(() => flushOnTimer(record), wait);
  heldDeltas.set(record, { event, stream, bytes, timer, write });
  return true;
}
