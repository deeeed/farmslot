// When a session journal's appends reach the disk. All of them survive the host being killed; a
// flush is what makes them survive a power loss.
import { closeSync, fstatSync, fsyncSync, openSync, type Stats, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';

import { fenceRecord } from './delta-batch.js';
import type { JournalEntry, PersistedSessionState, SessionRecord } from './types.js';

/** How long an append waits for its flush, so that one covers many of them. */
const JOURNAL_FLUSH_MS = 250;

/** The file a session's entries went to, and how long it is at least. */
interface AppendedFile {
  journal: string;
  dev: number;
  ino: number;
  size: number;
}
const appended = new WeakMap<SessionRecord, AppendedFile>();
/** Those with appends not flushed yet. A flush that does not wait takes them out. */
const unflushed = new Map<SessionRecord, AppendedFile>();
let scheduled = false;

/**
 * Whether an entry may be flushed after its append returns: text a turn is still producing, or a
 * change to a process tree already on record. A power loss ends those processes too.
 */
export function canFlushLater(entry: JournalEntry, previous: PersistedSessionState): boolean {
  const { event, processes, processesAdded, ...rest } = entry;
  if (Object.keys(rest).length) return false;
  // Cleanup after a restart needs a process list, even an outdated one.
  if ((processes || processesAdded) && !previous.processes) return false;
  return (
    !event ||
    event.type === 'text.delta' ||
    event.type === 'thinking.delta' ||
    event.type === 'tool.output.delta'
  );
}

/**
 * Append one entry; true when that created the journal. It is on the disk when this returns, with
 * everything before it, unless it may be flushed `later`: then within about `JOURNAL_FLUSH_MS`, off
 * the event loop.
 */
export function appendEntry(
  record: SessionRecord,
  journal: string,
  entry: JournalEntry,
  later: boolean,
): boolean {
  const line = Buffer.from(`${JSON.stringify(entry)}\n`);
  const fd = openSync(journal, 'a', 0o600);
  let before: Stats;
  try {
    before = fstatSync(fd);
    assertAppended(before, appended.get(record));
    writeFileSync(fd, line);
    if (!later) fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const { dev, ino } = before;
  const file = (later && unflushed.get(record)) || { journal, dev, ino, size: 0 };
  file.size = before.size + line.length;
  appended.set(record, file);
  if (later) {
    unflushed.set(record, file);
    schedule();
  } else unflushed.delete(record);
  return before.size === 0;
}

/** Whatever is at the path now must hold all that was appended, or a replay would miss it. */
function assertAppended(found: Stats, file: AppendedFile | undefined): void {
  if (file && (found.dev !== file.dev || found.ino !== file.ino || found.size < file.size))
    throw new Error('Native session journal was replaced or truncated');
}

/**
 * Check the journal, and flush now what is waiting. A reader keeps the position it is given, so
 * the journal must still reach that position after a power loss.
 */
export function flushJournal(record: SessionRecord): void {
  const file = appended.get(record);
  if (!file) return;
  try {
    const fd = openSync(file.journal, 'r');
    try {
      assertAppended(fstatSync(fd), file);
      if (unflushed.has(record)) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    fenceRecord(record, error);
    throw error;
  } finally {
    unflushed.delete(record);
  }
}

function schedule(): void {
  if (scheduled) return;
  scheduled = true;
  // The host may exit meanwhile: what it appended survives it.
  setTimeout(() => void flushWaiting(), JOURNAL_FLUSH_MS).unref();
}

/** One journal at a time, so a slow disk never takes all the host's file threads. */
async function flushWaiting(): Promise<void> {
  for (const [record, file] of [...unflushed]) {
    // A flush that did not wait covers these appends, and the journal may since be archived.
    const superseded = () => unflushed.get(record) !== file;
    if (superseded()) continue;
    // More can be appended during each await; this flush answers for what is there now.
    const before = { ...file };
    try {
      const handle = await open(file.journal, 'r');
      try {
        assertAppended(await handle.stat(), before);
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (superseded()) continue;
      unflushed.delete(record);
      fenceRecord(record, error);
      process.stderr.write(
        `Native session ${record.info.id} failed to flush its journal: ${String(error)}\n`,
      );
      continue;
    }
    if (!superseded() && file.size === before.size) unflushed.delete(record);
  }
  scheduled = false;
  if (unflushed.size) schedule();
}
