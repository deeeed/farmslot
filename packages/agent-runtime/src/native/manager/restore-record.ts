// What a session's journal keeps about file restores, and the checkouts being restored right now.
import { realpathSync } from 'node:fs';

import type { NativeFilesRestoredData, NativeTurnChanges } from '@farmslot/protocol';

import { isWithin } from '../../execution-template/bundled-catalog.js';

import { appendSessionEvent } from './events.js';
import type { ManagerState, SessionRecord } from './types.js';

/** Files the note names; the agent finds the rest with Git. */
const NOTE_FILES_LIMIT = 20;

/** One journal entry holds the event, what the agent is told next, and the end of the restore. */
export function recordRestoredFiles(
  state: ManagerState,
  record: SessionRecord,
  data: NativeFilesRestoredData,
  changes: NativeTurnChanges,
): void {
  const files = new Set([
    ...(record.fileRestore?.untold ?? []),
    ...changes.files.map((file) => file.path),
  ]);
  record.fileRestore = { untold: [...files] };
  appendSessionEvent(state, record, { type: 'files.restored', changes, data: { ...data } });
}

/**
 * A restore whose host died after it began writing: its event says what it set out to change, so
 * that its safety checkpoint can still undo it.
 */
export function recordInterruptedRestore(state: ManagerState, record: SessionRecord): void {
  const writing = record.fileRestore?.writing;
  if (!writing) return;
  const { changes, ...data } = writing;
  recordRestoredFiles(state, record, { ...data, incomplete: true }, changes);
}

/** Tells the agent that files changed under it, ahead of the first message after a restore. */
export function restoredFilesNote(record: SessionRecord): string | undefined {
  const files = record.fileRestore?.untold;
  if (!files?.length) return undefined;
  const more = files.length - NOTE_FILES_LIMIT;
  const names = files.slice(0, NOTE_FILES_LIMIT).map((file) => JSON.stringify(file));
  return `[Farmslot] Since your last turn the user restored files in this working tree to an earlier checkpoint. HEAD, the index and branches did not move. Read these files again before you rely on them or edit them: ${names.join(', ')}${more > 0 ? ` and ${more} more` : ''}.\n\n`;
}

interface RestoringCheckout {
  root: string;
  done: Promise<void>;
}
const restoringCheckouts = new WeakMap<ManagerState, Set<RestoringCheckout>>();

/**
 * Keeps sessions from starting in the checkout at `root` until the returned function is called.
 * Taken before looking for other sessions there, so that each side sees the other. Undefined when
 * another restore has it.
 */
export function holdCheckout(state: ManagerState, root: string): (() => void) | undefined {
  const all = restoringCheckouts.get(state) ?? new Set();
  if ([...all].some((held) => held.root === root)) return undefined;
  let release = () => {};
  const held = { root, done: new Promise<void>((resolve) => (release = resolve)) };
  restoringCheckouts.set(state, all.add(held));
  return () => {
    all.delete(held);
    release();
  };
}

/**
 * The restore writing in the checkout around `cwd`, if any. A runner must not start there before it
 * is done; look again after waiting, and reserve the session in the same tick as the last look.
 */
export function restoreAround(state: ManagerState, cwd: string): Promise<void> | undefined {
  const all = restoringCheckouts.get(state);
  if (!all?.size) return undefined;
  const real = realpathSync(cwd);
  return [...all].find(({ root }) => isWithin(root, real))?.done;
}
