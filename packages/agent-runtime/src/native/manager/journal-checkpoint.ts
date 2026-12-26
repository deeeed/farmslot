// Exact resume points for scanning a long journal, so a missing or outdated summary costs reading
// what was appended since the last one instead of the whole file.
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, join } from 'node:path';

import {
  foldNativeSessionAnalyticsEvent,
  type NativeSessionAnalyticsAccumulator,
  type NativeSessionEvent,
  type NativeSessionInfo,
} from '@farmslot/protocol';

import { readJournalOwnerSync } from '../journal-owner.js';
import { durableWrite, forEachJournalLineSync, privateDirectory, readJson } from '../storage.js';

import { SAVED_WINDOW_VERSION, type SavedTurnIndex, TurnIndex } from './turn-window.js';
import {
  type JournalEntry,
  type ManagerState,
  NativeCommandReceipts,
  type SessionRecord,
  type StoredCommand,
} from './types.js';

/** How much a journal grows between checkpoints: what a later scan reads at most, about. */
export const CHECKPOINT_BYTES = 8 * 1024 * 1024;
/** A running session folds at most this much in one write; a longer gap waits for a replay. */
const LIVE_FOLD_BYTES = 4 * CHECKPOINT_BYTES;
/** The bytes before a checkpoint that must still be the ones it was folded from. */
const DIGEST_BYTES = 64 * 1024;
/** A checkpoint holds what a saved window is made of, so a new window version starts both again. */
const CHECKPOINT_VERSION = `1.${SAVED_WINDOW_VERSION}`;

interface CheckpointState {
  /** Bytes of the journal folded, up to and including a newline. */
  offset: number;
  /** The journal file, and a digest of its bytes just before `offset`. */
  ino: number;
  digest: string;
  info: NativeSessionInfo;
  context?: Record<string, string>;
  pending: NativeSessionEvent[];
  restoring: boolean;
  commands: StoredCommand[];
  /** Queued command IDs in queue order, which a steer that was refused can change. */
  queued: string[];
  first?: NativeSessionEvent;
  analytics?: NativeSessionAnalyticsAccumulator;
  index: SavedTurnIndex;
}

interface SavedCheckpoint {
  version: string;
  /** Of `state`, so one that was altered or cut short is never resumed from. */
  checksum: string;
  state: CheckpointState;
}

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('base64url');

/**
 * An entry marked `sameAvailableCommands` leaves out the command catalog its session kept, so a
 * long session doesn't repeat it in every snapshot. Any other info is whole, as older hosts wrote
 * every one: there a missing catalog means none.
 */
export function restoreJournalInfo(
  entry: Pick<JournalEntry, 'info' | 'sameAvailableCommands'> & { info: NativeSessionInfo },
  previous: NativeSessionInfo | undefined,
): NativeSessionInfo {
  return entry.sameAvailableCommands && previous?.availableCommands
    ? { ...entry.info, availableCommands: previous.availableCommands }
    : entry.info;
}

/** What a settled session's summary needs from its journal, one entry at a time. */
export class JournalFold {
  /** The journal's first `offset` bytes are folded. */
  offset = 0;
  info?: NativeSessionInfo;
  context?: Record<string, string>;
  pending: NativeSessionEvent[] = [];
  restoring = false;
  first?: NativeSessionEvent;
  analytics?: NativeSessionAnalyticsAccumulator;
  index = new TurnIndex();
  readonly commands = new NativeCommandReceipts();

  add(entry: JournalEntry, end: number): void {
    this.offset = end;
    if (entry.info !== undefined)
      this.info = restoreJournalInfo({ ...entry, info: entry.info }, this.info);
    if (entry.context !== undefined) this.context = entry.context;
    if (entry.pending !== undefined) this.pending = entry.pending;
    if (entry.fileRestore) this.restoring = Boolean(entry.fileRestore.writing);
    if (!this.info?.workerManaged)
      for (const command of entry.commands ?? []) this.commands.set(command.commandId, command);
    if (!entry.event) return;
    this.first ??= entry.event;
    this.index.add(entry.event, this.commands);
    this.analytics = foldNativeSessionAnalyticsEvent(this.analytics, entry.event);
  }
}

/** Fold what `fold` has not read of the journal yet. */
export function foldJournal(journal: string, fold: JournalFold): void {
  forEachJournalLineSync(
    journal,
    (line, end) => fold.add(JSON.parse(line) as JournalEntry, end),
    fold.offset,
  );
}

export function checkpointPath(state: Pick<ManagerState, 'root'>, journal: string): string {
  return join(state.root, 'scans', `${basename(journal, '.journal')}.json`);
}

/** Whether `path` is itself a directory: never a link into one that is not the host's. */
export function isOwnDirectory(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

export function removeCheckpoint(state: Pick<ManagerState, 'root'>, journal: string): void {
  if (isOwnDirectory(join(state.root, 'scans')))
    rmSync(checkpointPath(state, journal), { force: true });
}

/** Digest of the bytes just before `offset`; undefined unless they end a line of the journal. */
function digestBefore(journal: string, offset: number): string | undefined {
  const fd = openSync(journal, 'r');
  try {
    if (offset > fstatSync(fd).size) return undefined;
    const bytes = Buffer.alloc(Math.min(DIGEST_BYTES, offset));
    let filled = 0;
    while (filled < bytes.length) {
      const read = readSync(
        fd,
        bytes,
        filled,
        bytes.length - filled,
        offset - bytes.length + filled,
      );
      if (read <= 0) return undefined;
      filled += read;
    }
    return bytes.at(-1) === 10 ? sha256(bytes) : undefined;
  } finally {
    closeSync(fd);
  }
}

function readCheckpoint(
  state: Pick<ManagerState, 'root'>,
  journal: string,
): CheckpointState | undefined {
  const file = checkpointPath(state, journal);
  if (!isOwnDirectory(join(state.root, 'scans')) || !existsSync(file)) return undefined;
  try {
    const saved = readJson<Partial<SavedCheckpoint> | null>(file);
    return saved?.version === CHECKPOINT_VERSION &&
      saved.state &&
      saved.checksum === sha256(JSON.stringify(saved.state))
      ? saved.state
      : undefined;
  } catch (error) {
    // The journal is the authority, so a checkpoint that is torn, or not private to this user, is
    // not used and costs the full scan. It must not stop the host.
    console.warn(`Scan checkpoint of ${basename(journal)} not used:`, error);
    return undefined;
  }
}

/**
 * A fold resumed from the journal's checkpoint, or an empty one. The checkpoint counts only for the
 * same file, whose first line still names the same owner and which still has the bytes the
 * checkpoint ended at; like a summary, it relies on a journal only ever being appended to.
 */
export function openFold(state: ManagerState, journal: string): JournalFold {
  const fold = new JournalFold();
  const saved = readCheckpoint(state, journal);
  if (
    !saved ||
    saved.ino !== statSync(journal).ino ||
    saved.info.id !== basename(journal, '.journal') ||
    saved.info.ownerPrincipalId !== readJournalOwnerSync(journal) ||
    saved.digest !== digestBefore(journal, saved.offset)
  )
    return fold;
  fold.offset = saved.offset;
  fold.info = saved.info;
  fold.context = saved.context;
  fold.pending = saved.pending;
  fold.restoring = saved.restoring;
  fold.first = saved.first;
  fold.analytics = saved.analytics;
  fold.index = TurnIndex.restore(saved.index);
  for (const command of saved.commands) fold.commands.set(command.commandId, command);
  fold.commands.restoreQueue(saved.queued);
  return fold;
}

/**
 * Run checkpoint upkeep whose failure (a full disk, say) must not fail what it follows: a caller
 * told that its durable entry failed would undo it in memory. A later scan then only reads more.
 */
function optional(journal: string, run: () => void): void {
  try {
    run();
  } catch (error) {
    console.warn(`No scan checkpoint for ${basename(journal)}:`, error);
  }
}

/** Save a fold that read at least `CHECKPOINT_BYTES` past byte `from`, where it started. */
export function saveFold(
  state: ManagerState,
  journal: string,
  fold: JournalFold,
  from: number,
): void {
  const { info } = fold;
  if (!info || fold.offset - from < CHECKPOINT_BYTES) return;
  optional(journal, () => {
    const digest = digestBefore(journal, fold.offset);
    if (!digest) return;
    const saved: CheckpointState = {
      offset: fold.offset,
      ino: statSync(journal).ino,
      digest,
      info,
      context: fold.context,
      pending: fold.pending,
      restoring: fold.restoring,
      commands: [...fold.commands.values()],
      queued: Array.from(fold.commands.queuedValues(), ({ commandId }) => commandId),
      first: fold.first,
      analytics: fold.analytics,
      index: fold.index.save(),
    };
    privateDirectory(join(state.root, 'scans'));
    durableWrite(checkpointPath(state, journal), {
      version: CHECKPOINT_VERSION,
      checksum: sha256(JSON.stringify(saved)),
      state: saved,
    } satisfies SavedCheckpoint);
  });
}

/** A fold for a replay to feed when the journal's next checkpoint is due. */
export function dueFold(state: ManagerState, journal: string): JournalFold | undefined {
  const { size } = statSync(journal);
  if (size < CHECKPOINT_BYTES) return undefined;
  const fold = openFold(state, journal);
  return size - fold.offset < CHECKPOINT_BYTES ? undefined : fold;
}

/** Journal bytes at each running session's last checkpoint, or at the last attempt at one. */
const checkpointed = new WeakMap<SessionRecord, number>();

/**
 * Keep a running session's checkpoint within reach of its journal's end, so a host that stops
 * without writing a summary leaves little to read. Folded from the journal, never from memory.
 */
export function advanceCheckpoint(
  state: ManagerState,
  record: SessionRecord,
  journal: string,
  size: number,
): void {
  if (size - (checkpointed.get(record) ?? 0) < CHECKPOINT_BYTES) return;
  checkpointed.set(record, size);
  optional(journal, () => {
    const fold = openFold(state, journal);
    const from = fold.offset;
    if (size - from < CHECKPOINT_BYTES) checkpointed.set(record, from);
    else if (size - from <= LIVE_FOLD_BYTES) {
      foldJournal(journal, fold);
      saveFold(state, journal, fold, from);
    }
  });
}
