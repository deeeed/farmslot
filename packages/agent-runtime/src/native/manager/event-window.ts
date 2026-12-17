// A session keeps only its recent events in memory; earlier ones are read back from its journal.
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';

import type { NativeSessionEvent } from '@farmslot/protocol';

import type { EventWindow, JournalEntry, SessionRecord } from './types.js';

/** Enough for the live tail and the active conversation projection (128 events, 832 KiB). */
export const RETAINED_EVENTS = 1_000;
export const RETAINED_EVENT_BYTES = 4 * 1024 * 1024;
/** Trimming drops to this share of the limits, so it runs once per many appends. */
const TRIM_TO = 0.75;

type EventRecord = Pick<SessionRecord, 'events' | 'eventWindow'>;

/** A window over a journal none of whose `count` events are retained, as for a dormant session. */
export function journalWindow(journal: string, count: number): EventWindow {
  return { before: count, journal, sizes: [], bytes: 0 };
}

/** Every this many events, the byte offset of the journal line holding the next one. */
export const INDEX_STRIDE = 256;
/** Journals whose index is kept; each costs one number per `INDEX_STRIDE` events. */
const INDEXED_JOURNALS = 256;

interface JournalIndex {
  /** Bytes of complete lines indexed so far. */
  end: number;
  events: number;
  offsets: number[];
}

const journalIndexes = new Map<string, JournalIndex>();

/**
 * Visit each complete line from byte `start`, with its offset; `false` stops. A journal is only
 * ever appended to, so an incomplete last line is a write still in progress and is left alone.
 * Returns the offset after the last complete line read.
 */
function scanJournalLines(
  path: string,
  start: number,
  visit: (line: string, offset: number) => unknown,
): number {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let carry = Buffer.alloc(0);
    let offset = start;
    let lineStart = start;
    while (offset < size) {
      const read = readSync(fd, chunk, 0, Math.min(chunk.length, size - offset), offset);
      if (read <= 0) break;
      const data = carry.length
        ? Buffer.concat([carry, chunk.subarray(0, read)])
        : chunk.subarray(0, read);
      offset += read;
      let from = 0;
      for (let newline = data.indexOf(10, from); newline !== -1; newline = data.indexOf(10, from)) {
        if (newline > from && visit(data.toString('utf8', from, newline), lineStart) === false)
          return lineStart + newline - from + 1;
        lineStart += newline - from + 1;
        from = newline + 1;
      }
      carry = Buffer.from(data.subarray(from));
    }
    return lineStart;
  } finally {
    closeSync(fd);
  }
}

/** The journal's event index, extended over lines appended since it was last read. */
function journalIndex(path: string): JournalIndex {
  let index = journalIndexes.get(path);
  journalIndexes.delete(path);
  if (!index || statSync(path).size < index.end) index = { end: 0, events: 0, offsets: [] };
  const extending = index;
  extending.end = scanJournalLines(path, extending.end, (line, offset) => {
    if (!(JSON.parse(line) as JournalEntry).event) return;
    if (extending.events % INDEX_STRIDE === 0) extending.offsets.push(offset);
    extending.events++;
  });
  journalIndexes.set(path, index);
  if (journalIndexes.size > INDEXED_JOURNALS)
    journalIndexes.delete(journalIndexes.keys().next().value!);
  return index;
}

/** UTF-8 bytes of an event's journal encoding. */
const encodedBytes = (event: NativeSessionEvent) => Buffer.byteLength(JSON.stringify(event));

/** Events of the session so far, retained or not; also the sequence of the latest one. */
export function eventCount(record: EventRecord): number {
  return (record.eventWindow?.before ?? 0) + record.events.length;
}

/**
 * Retain the session's next event, dropping the oldest retained ones past the limits. `bytes` is
 * its UTF-8 size in the journal (replay passes its whole line, an upper bound). Returns what was
 * dropped: those are only in `journal` from now on.
 */
export function retainEvent(
  record: EventRecord,
  journal: string,
  event: NativeSessionEvent,
  bytes = encodedBytes(event),
): NativeSessionEvent[] {
  if (!record.eventWindow) {
    const sizes = record.events.map(encodedBytes);
    record.eventWindow = { before: 0, journal, sizes, bytes: sizes.reduce((a, b) => a + b, 0) };
  }
  const window = record.eventWindow;
  record.events.push(event);
  window.sizes.push(bytes);
  window.bytes += bytes;
  if (record.events.length <= RETAINED_EVENTS && window.bytes <= RETAINED_EVENT_BYTES) return [];
  let drop = 0;
  let bytesAfter = window.bytes;
  while (
    drop < record.events.length - 1 &&
    (record.events.length - drop > RETAINED_EVENTS * TRIM_TO ||
      bytesAfter > RETAINED_EVENT_BYTES * TRIM_TO)
  )
    bytesAfter -= window.sizes[drop++]!;
  window.sizes.splice(0, drop);
  window.bytes = bytesAfter;
  window.before += drop;
  return record.events.splice(0, drop);
}

/**
 * Visit the events at positions `(after, end]`, in order, reading the ones no longer retained from
 * the journal without keeping them. A visitor returning `false` stops the walk.
 */
export function forEachEvent(
  record: EventRecord,
  after: number,
  end: number,
  visit: (event: NativeSessionEvent) => unknown,
): void {
  const before = record.eventWindow?.before ?? 0;
  if (after < before && after < end) {
    const last = Math.min(end, before);
    const { offsets } = journalIndex(record.eventWindow!.journal);
    // Seek to the indexed line at or before the cursor instead of scanning from the start.
    const checkpoint = Math.max(0, Math.min(Math.floor(after / INDEX_STRIDE), offsets.length - 1));
    let position = checkpoint * INDEX_STRIDE;
    let stopped = false;
    scanJournalLines(record.eventWindow!.journal, offsets[checkpoint] ?? 0, (line) => {
      const { event } = JSON.parse(line) as JournalEntry;
      if (!event || ++position <= after) return true;
      if (visit(event) === false) stopped = true;
      return !stopped && position < last;
    });
    if (stopped) return;
  }
  for (let index = Math.max(after, before) - before; index < end - before; index++) {
    const event = record.events[index];
    if (!event || visit(event) === false) return;
  }
}

/**
 * The events at positions `(after, min(end, after + limit)]`, at most `maxBytes` of them (always at
 * least one). A slice no longer retained is read from the journal, seeking by its index.
 */
function boundedEvents(
  record: EventRecord,
  after: number,
  end: number,
  limit: number,
  maxBytes: number,
): NativeSessionEvent[] {
  const last = Math.min(end, after + limit);
  const events: NativeSessionEvent[] = [];
  if (last <= after) return events;
  let bytes = 0;
  const take = (event: NativeSessionEvent) => {
    const size = Buffer.byteLength(JSON.stringify(event));
    if (events.length && bytes + size > maxBytes) return false;
    events.push(event);
    bytes += size;
  };
  forEachEvent(record, after, last, take);
  return events;
}

/** The events at positions `(after, min(end, after + limit)]`. */
export function eventsBetween(
  record: EventRecord,
  after: number,
  end: number,
  limit = Infinity,
): NativeSessionEvent[] {
  return boundedEvents(record, after, end, limit, Infinity);
}

/** A page of at most `limit` events after `after`, cut at 2 MiB (always at least one event). */
export function eventPage(
  record: EventRecord,
  after: number,
  end: number,
  limit: number,
): NativeSessionEvent[] {
  return boundedEvents(record, after, end, limit, 2 * 1024 * 1024);
}
