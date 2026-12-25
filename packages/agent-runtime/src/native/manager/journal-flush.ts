// When streamed text in a session journal reaches the disk. Every other entry is flushed as it is
// appended. All of them survive the host being killed; a flush makes them survive a power loss.
import { closeSync, fsyncSync, openSync, writeSync } from 'node:fs';
import { open } from 'node:fs/promises';

import type { NativeSessionEvent } from '@farmslot/protocol';

import { fenceRecord } from './delta-batch.js';
import type { JournalEntry, SessionRecord } from './types.js';

/** How long streamed text waits for its flush, so that one covers many entries. */
const JOURNAL_FLUSH_MS = 250;

const STREAMED_TEXT: ReadonlySet<NativeSessionEvent['type']> = new Set([
  'text.delta',
  'thinking.delta',
  'tool.output.delta',
]);

interface Tail {
  journal: string;
  /** Where its first entry starts in the journal. */
  start: number;
  entries: Buffer[];
}

/** The end of each journal that has streamed text not known to be on the disk. */
const tails = new Map<SessionRecord, Tail>();
/** The record whose journal is being flushed off the event loop. */
let flushing: SessionRecord | undefined;
let scheduled = false;

/** Whether an entry is nothing but text a turn is still producing. */
export function isStreamedText({ event, ...rest }: JournalEntry): boolean {
  return !!event && STREAMED_TEXT.has(event.type) && !Object.keys(rest).length;
}

/** Flush the entry just appended at `start` within about `JOURNAL_FLUSH_MS`, off the event loop. */
export function flushLater(
  record: SessionRecord,
  journal: string,
  start: number,
  entry: Buffer,
): void {
  const tail = tails.get(record);
  if (tail) tail.entries.push(entry);
  else tails.set(record, { journal, start, entries: [entry] });
  schedule();
}

/**
 * A background flush under way may have failed already, and a disk can then drop what it covered
 * while the next flush succeeds. Writing the tail again puts it under that next flush.
 */
export function rewriteTail(record: SessionRecord): void {
  const tail = tails.get(record);
  if (!tail || flushing !== record) return;
  const bytes = Buffer.concat(tail.entries);
  const fd = openSync(tail.journal, 'r+');
  try {
    for (let done = 0; done < bytes.length; )
      done += writeSync(fd, bytes, done, bytes.length - done, tail.start + done);
  } finally {
    closeSync(fd);
  }
}

/** Flush the whole file now. A failure that covers waiting text may have lost it. */
export function flushNow(record: SessionRecord, fd: number): void {
  try {
    fsyncSync(fd);
  } catch (error) {
    if (tails.delete(record)) fenceRecord(record, error);
    throw error;
  }
  tails.delete(record);
}

/**
 * Flush now what is waiting. A reader keeps the position it is given, so the journal must still
 * reach that position after a power loss.
 */
export function flushJournal(record: SessionRecord): void {
  const tail = tails.get(record);
  if (!tail) return;
  const fd = openSync(tail.journal, 'r');
  try {
    rewriteTail(record);
    flushNow(record, fd);
  } finally {
    closeSync(fd);
  }
}

function schedule(): void {
  if (scheduled) return;
  scheduled = true;
  // The host may exit meanwhile: what it appended survives it.
  setTimeout(() => void flushTails(), JOURNAL_FLUSH_MS).unref();
}

function failed(record: SessionRecord, error: unknown): void {
  tails.delete(record);
  fenceRecord(record, error);
  process.stderr.write(
    `Native session ${record.info.id} failed to flush its journal: ${String(error)}\n`,
  );
}

/** One journal at a time, so a slow disk never takes all the host's file threads. */
async function flushTails(): Promise<void> {
  for (const record of [...tails.keys()]) {
    const tail = tails.get(record);
    if (!tail) continue;
    const covered = tail.entries.length;
    flushing = record;
    try {
      const file = await open(tail.journal, 'r');
      try {
        // A failure is recorded before anything else is awaited, even if a later flush succeeded.
        await file.sync().catch((error: unknown) => failed(record, error));
      } finally {
        await file.close();
      }
    } catch (error) {
      // The journal of a session closed meanwhile may be archived: its text was flushed first.
      if (tails.has(record)) failed(record, error);
    }
    flushing = undefined;
    // Text appended meanwhile waits for the next flush.
    if (tails.get(record) !== tail) continue;
    for (const entry of tail.entries.splice(0, covered)) tail.start += entry.length;
    if (!tail.entries.length) tails.delete(record);
  }
  scheduled = false;
  if (tails.size) schedule();
}
