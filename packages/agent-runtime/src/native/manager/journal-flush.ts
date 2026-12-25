// When a session journal's appends reach the disk. All of them survive the host being killed; a
// flush is what makes them survive a power loss.
import { closeSync, fstatSync, fsyncSync, openSync } from 'node:fs';
import { open } from 'node:fs/promises';

import type { JournalEntry, PersistedSessionState, SessionRecord } from './types.js';

/** How long an append waits for its flush, so that one covers many of them. */
const JOURNAL_FLUSH_MS = 250;

interface Unflushed {
  journal: string;
  /** The journal's length after its last append. A disk that fails a flush can drop some of it. */
  bytes: number;
  /** A flush failed: the next append or read flushes, and reports the error. */
  failed?: boolean;
}

/** Journals with appends not flushed yet. */
const unflushed = new Map<SessionRecord, Unflushed>();
let scheduled = false;

/**
 * Whether an entry may be flushed after its append returns: text a turn is still producing, or a
 * change to a process tree already on record. A power loss ends those processes too.
 */
export function canFlushLater(
  record: SessionRecord,
  entry: JournalEntry,
  previous: PersistedSessionState,
): boolean {
  const { event, processes, processesAdded, ...rest } = entry;
  if (Object.keys(rest).length || unflushed.get(record)?.failed) return false;
  // Cleanup after a restart needs a process list, even an outdated one.
  if ((processes || processesAdded) && !previous.processes) return false;
  return (
    !event ||
    event.type === 'text.delta' ||
    event.type === 'thinking.delta' ||
    event.type === 'tool.output.delta'
  );
}

/** Flush what was just appended within about `JOURNAL_FLUSH_MS`, off the event loop. */
export function flushLater(record: SessionRecord, journal: string, bytes: number): void {
  const waiting = unflushed.get(record);
  if (waiting) waiting.bytes = bytes;
  else unflushed.set(record, { journal, bytes });
  schedule();
}

/** A flush of the whole file covered every append so far. */
export function journalFlushed(record: SessionRecord): void {
  unflushed.delete(record);
}

/** Dropped entries cannot be flushed again, so nothing may be read or appended past them. */
export function assertJournalWhole(record: SessionRecord, bytes: number): void {
  if (bytes < (unflushed.get(record)?.bytes ?? 0))
    throw new Error('Native journal lost entries that its disk failed to flush');
}

/**
 * A flush that did not wait. If it fails, a later one that succeeds in the background would hide
 * the entries this one dropped.
 */
export function flushNow(record: SessionRecord, fd: number): void {
  try {
    fsyncSync(fd);
  } catch (error) {
    const waiting = unflushed.get(record);
    if (waiting) waiting.failed = true;
    throw error;
  }
}

/**
 * Flush now what is waiting. A reader keeps the position it is given, so the journal must still
 * reach that position after a power loss.
 */
export function flushJournal(record: SessionRecord): void {
  const waiting = unflushed.get(record);
  if (!waiting) return;
  const fd = openSync(waiting.journal, 'r');
  try {
    flushNow(record, fd);
    assertJournalWhole(record, fstatSync(fd).size);
  } finally {
    closeSync(fd);
  }
  journalFlushed(record);
}

function schedule(): void {
  if (scheduled) return;
  scheduled = true;
  // The host may exit meanwhile: what it appended survives it.
  setTimeout(() => void flushWaiting(), JOURNAL_FLUSH_MS).unref();
}

/** One journal at a time, so a slow disk never takes all the host's file threads. */
async function flushWaiting(): Promise<void> {
  for (const [record, waiting] of [...unflushed]) {
    // A flush that did not wait covers these appends, and the journal may since be archived.
    const superseded = () => unflushed.get(record) !== waiting;
    if (superseded() || waiting.failed) continue;
    const { bytes } = waiting;
    try {
      const file = await open(waiting.journal, 'r');
      try {
        await file.sync();
      } finally {
        await file.close();
      }
    } catch (error) {
      if (superseded()) continue;
      waiting.failed = true;
      process.stderr.write(
        `Native session ${record.info.id} failed to flush its journal: ${String(error)}\n`,
      );
      continue;
    }
    if (!superseded() && waiting.bytes === bytes) unflushed.delete(record);
  }
  scheduled = false;
  if ([...unflushed.values()].some((waiting) => !waiting.failed)) schedule();
}
