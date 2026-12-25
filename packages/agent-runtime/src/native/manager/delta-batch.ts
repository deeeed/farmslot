// Streamed deltas are journaled in batches, so a stream takes fewer journal entries.
import type { NativeEventInput } from '../types.js';

import type { SessionRecord } from './types.js';

/** Target delay after the previous write. A busy event loop can delay the timer. */
export const DELTA_BATCH_MS = 32;
/** Held text that is written at once. */
export const DELTA_BATCH_BYTES = 16 * 1024;

interface HeldDelta {
  event: NativeEventInput;
  /** Which stream it continues: the encoded event without its text and duration. */
  stream: string;
  bytes: number;
  deadline: number;
  timer: ReturnType<typeof setTimeout>;
  write: (event: NativeEventInput) => void;
}

const heldDeltas = new Map<SessionRecord, HeldDelta>();
const lastWrites = new WeakMap<SessionRecord, number>();
/** Memory may be ahead of the disk. Only replay can reconcile it. */
const failures = new WeakMap<SessionRecord, { error: unknown }>();
let failedWrite = false;

/**
 * After an event or a flush that failed, every read and write of the session fails until it is
 * replayed. Text still held has no journal to go to.
 */
export function fenceRecord(record: SessionRecord, error: unknown): void {
  clearTimeout(heldDeltas.get(record)?.timer);
  heldDeltas.delete(record);
  failedWrite = true;
  failures.set(record, { error });
}

function deltaField(event: NativeEventInput): 'text' | 'chunk' | undefined {
  if (event.type === 'text.delta' || event.type === 'thinking.delta') return 'text';
  return event.type === 'tool.output.delta' ? 'chunk' : undefined;
}

function assertNotFenced(record: SessionRecord): void {
  const failure = failures.get(record);
  if (failure) throw failure.error;
}

/** Write what is held for a session now. Everything else it journals or reads comes after it. */
export function flushDeltas(record: SessionRecord): void {
  assertNotFenced(record);
  const held = heldDeltas.get(record);
  if (!held) return;
  clearTimeout(held.timer);
  heldDeltas.delete(record);
  writeDelta(record, held.event, held.write);
}

function writeDelta(
  record: SessionRecord,
  event: NativeEventInput,
  write: HeldDelta['write'],
): void {
  lastWrites.set(record, performance.now());
  try {
    write(event);
  } catch (error) {
    fenceRecord(record, error);
    throw error;
  }
}

function flushOnTimer(record: SessionRecord): void {
  try {
    flushDeltas(record);
  } catch (error) {
    // The record stays fenced. Report the failed background write without stopping other sessions.
    process.stderr.write(
      `Native session ${record.info.id} failed to journal deltas: ${String(error)}\n`,
    );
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
      process.exit(1);
    }
    // An earlier failed timer is no longer held, but the supervisor must not report a clean stop.
    if (failedWrite) process.exit(1);
    process.kill(process.pid, 'SIGTERM');
  });
}

/** Journal a delta now or batch it with its stream. Only non-deltas go back to the caller. */
export function appendDelta(
  record: SessionRecord,
  event: NativeEventInput,
  write: (event: NativeEventInput) => void,
): boolean {
  const field = deltaField(event);
  const text = field && event[field];
  if (!text) return false;
  assertNotFenced(record);
  const stream = JSON.stringify({ ...event, [field]: undefined, durationMs: undefined });
  const held = heldDeltas.get(record);
  const bytes = Buffer.byteLength(text);
  if (
    held?.stream === stream &&
    held.bytes + bytes <= DELTA_BATCH_BYTES &&
    performance.now() < held.deadline
  ) {
    const durationMs = event.durationMs ?? held.event.durationMs;
    held.event = {
      ...event,
      [field]: `${held.event[field]}${text}`,
      ...(durationMs === undefined ? {} : { durationMs }),
    };
    held.bytes += bytes;
    if (held.bytes >= DELTA_BATCH_BYTES) flushDeltas(record);
    return true;
  }
  flushDeltas(record);
  const now = performance.now();
  const wait = (lastWrites.get(record) ?? -Infinity) + DELTA_BATCH_MS - now;
  if (wait <= 0 || bytes >= DELTA_BATCH_BYTES) {
    writeDelta(record, event, write);
    return true;
  }
  const timer = setTimeout(() => flushOnTimer(record), wait);
  heldDeltas.set(record, { event, stream, bytes, deadline: now + wait, timer, write });
  return true;
}
