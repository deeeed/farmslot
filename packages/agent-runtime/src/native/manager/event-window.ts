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

/** Seek checkpoints kept per journal: a few KiB, however long the journal grows. */
export const JOURNAL_CHECKPOINTS = 512;
/** Journals whose seek index is kept. */
const INDEXED_JOURNALS = 256;

/**
 * Where events start in one journal, learned while pages are read: a checkpoint every `stride`
 * events up to `events`, whose lines end at byte `end`. A journal is only appended to; another
 * file (inode) or a shorter one starts the index again.
 */
interface JournalIndex {
  ino: number;
  stride: number;
  offsets: number[];
  events: number;
  end: number;
}

const journalIndexes = new Map<string, JournalIndex>();

function journalIndex(path: string): JournalIndex {
  const { ino, size } = statSync(path);
  let index = journalIndexes.get(path);
  journalIndexes.delete(path);
  if (!index || index.ino !== ino || size < index.end)
    index = { ino, stride: 256, offsets: [], events: 0, end: 0 };
  journalIndexes.set(path, index);
  if (journalIndexes.size > INDEXED_JOURNALS)
    journalIndexes.delete(journalIndexes.keys().next().value!);
  return index;
}

/** Note an event line at `offset`, the next one after the indexed ones. */
function indexEvent(index: JournalIndex, offset: number): void {
  if (index.events % index.stride === 0) index.offsets.push(offset);
  index.events++;
  if (index.offsets.length <= JOURNAL_CHECKPOINTS) return;
  index.stride *= 2;
  index.offsets = index.offsets.filter((_, at) => at % 2 === 0);
}

/** Small reads: a page usually needs a few KiB past where it starts, and a probe one line. */
const READ_BYTES = 64 * 1024;
const PROBE_BYTES = 16 * 1024;

/** Read the file in chunks from byte `start`, for a probe only up to `end`; `false` stops. */
function readChunks(
  path: string,
  start: number,
  end: number,
  visit: (chunk: Buffer, offset: number) => unknown,
): void {
  const fd = openSync(path, 'r');
  try {
    const size = Math.min(end, fstatSync(fd).size);
    const chunk = Buffer.allocUnsafe(end === Infinity ? READ_BYTES : PROBE_BYTES);
    for (let offset = start; offset < size; ) {
      const read = readSync(fd, chunk, 0, Math.min(chunk.length, size - offset), offset);
      if (read <= 0 || visit(chunk.subarray(0, read), offset) === false) return;
      offset += read;
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Visit each complete line from byte `start` that ends by `end`, with its offset and the offset
 * after it; `false` stops. An incomplete last line is a write still in progress and is left alone.
 */
function scanJournalLines(
  path: string,
  start: number,
  visit: (line: string, offset: number, next: number) => unknown,
  end = Infinity,
): void {
  // The chunks of a line longer than one, joined once it is complete.
  let parts: Buffer[] = [];
  let lineStart = start;
  readChunks(path, start, end, (chunk, offset) => {
    let from = 0;
    for (let newline = chunk.indexOf(10); newline !== -1; newline = chunk.indexOf(10, from)) {
      const piece = chunk.subarray(from, newline);
      const line = parts.length ? Buffer.concat([...parts, piece]) : piece;
      const next = offset + newline + 1;
      if (line.length && visit(line.toString('utf8'), lineStart, next) === false) return false;
      parts = [];
      lineStart = next;
      from = newline + 1;
    }
    if (from < chunk.length) parts.push(Buffer.from(chunk.subarray(from)));
    return true;
  });
}

/** Where the first line after byte `from` starts, or `end` when none does before it. */
function nextLineStart(path: string, from: number, end: number): number {
  let next = end;
  readChunks(path, from, end, (chunk, offset) => {
    const newline = chunk.indexOf(10);
    if (newline === -1) return true;
    next = offset + newline + 1;
    return false;
  });
  return next;
}

/** Bytes worth reading in order rather than halving further. */
const SEEK_BYTES = 128 * 1024;

/**
 * A line start from which the events after `after` can be read, found by halving the journal from
 * byte `start`, whose next event is at or before `after + 1`. Works because an event's sequence is
 * its position. Costs about one small read per halving, however long the journal is. A probe reads
 * on only past a huge line or lines without events, and never into what an earlier one ruled out,
 * so all probes together read the journal at most about once.
 */
function seekEvent(
  path: string,
  start: { position: number; offset: number },
  after: number,
): { position: number; offset: number } {
  let low = start;
  let high = statSync(path).size;
  while (high - low.offset > SEEK_BYTES) {
    const middle = low.offset + Math.floor((high - low.offset) / 2);
    let found: { position: number; offset: number } | undefined;
    scanJournalLines(
      path,
      nextLineStart(path, middle, high),
      (line, offset) => {
        const { event } = JSON.parse(line) as JournalEntry;
        if (event) found = { position: event.sequence - 1, offset };
        return !found;
      },
      high,
    );
    if (found && found.position <= after) low = found;
    else high = middle;
  }
  return low;
}

/**
 * Visit the journal's events at positions `(after, last]`, starting at the nearest known line at
 * or before `after`: a checkpoint, the end of what is indexed, or for events far past that end, a
 * line found by `seekEvent`. Lines passed beyond that end extend the index, so following pages to
 * the end reads a journal about once.
 */
function forEachJournalEvent(
  path: string,
  after: number,
  last: number,
  visit: (event: NativeSessionEvent) => unknown,
): boolean {
  const index = journalIndex(path);
  let position = 0;
  let offset = 0;
  const checkpoint = Math.floor(after / index.stride);
  if (after >= index.events) [position, offset] = [index.events, index.end];
  else if (checkpoint < index.offsets.length)
    [position, offset] = [checkpoint * index.stride, index.offsets[checkpoint]!];
  // Within the index a checkpoint is close; past its end, events can be any distance apart.
  if (after >= index.events && after > position)
    ({ position, offset } = seekEvent(path, { position, offset }, after));
  let stopped = false;
  scanJournalLines(path, offset, (line, lineOffset, next) => {
    const { event } = JSON.parse(line) as JournalEntry;
    const indexes = lineOffset === index.end;
    if (indexes) index.end = next;
    if (!event) return true;
    if (indexes) indexEvent(index, lineOffset);
    if (++position <= after) return true;
    if (visit(event) === false) stopped = true;
    return !stopped && position < last;
  });
  return stopped;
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
    const stopped = forEachJournalEvent(
      record.eventWindow!.journal,
      after,
      Math.min(end, before),
      visit,
    );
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
