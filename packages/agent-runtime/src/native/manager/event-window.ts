// A session keeps only its recent events in memory; earlier ones are read back from its journal.
import type { NativeSessionEvent } from '@farmslot/protocol';

import { forEachJournalLineReverseSync } from '../journal-tail.js';
import { forEachJournalLineSync } from '../storage.js';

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
  let position = 0;
  let stopped = false;
  if (after < before && after < end) {
    const last = Math.min(end, before);
    forEachJournalLineSync(record.eventWindow!.journal, (line) => {
      const { event } = JSON.parse(line) as JournalEntry;
      if (!event || ++position <= after) return;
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
 * least one). A slice no longer retained is read from whichever end of the journal is nearer.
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
  const before = record.eventWindow?.before ?? 0;
  let bytes = 0;
  const take = (event: NativeSessionEvent) => {
    const size = Buffer.byteLength(JSON.stringify(event));
    if (events.length && bytes + size > maxBytes) return false;
    events.push(event);
    bytes += size;
  };
  if (after >= before || after < before / 2) {
    forEachEvent(record, after, last, take);
    return events;
  }
  // Nearer the end: walk back to the slice, keeping only its own events.
  const tail: NativeSessionEvent[] = [];
  forEachJournalLineReverseSync(record.eventWindow!.journal, (line, meta) => {
    if (meta.trailingFragment) return;
    const { event } = JSON.parse(line) as JournalEntry;
    if (!event) return;
    if (event.sequence <= Math.min(last, before)) tail.push(event);
    return event.sequence > after + 1;
  });
  for (let index = tail.length - 1; index >= 0; index--)
    if (take(tail[index]!) === false) return events;
  if (last > before)
    for (const event of record.events.slice(0, last - before))
      if (take(event) === false) return events;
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
