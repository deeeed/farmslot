import { realpath } from 'node:fs/promises';

import {
  activeSubagentSummary,
  type NativeFilesRestoredData,
  type NativeSessionRestoreFilesResult,
} from '@farmslot/protocol';

import { isWithin } from '../../execution-template/bundled-catalog.js';
import type { NativeCheckpoints, NativeFileRestore } from '../checkpoint.js';
import { git } from '../workspace.js';

import { assertAdmissionOpen } from './admission.js';
import { checkpointsOf } from './checkpoints.js';
import { snapshotSession } from './conversation-view.js';
import { eventCount, eventPage } from './event-window.js';
import { persistRecord } from './journal.js';
import { ownedRecord } from './process-liveness.js';
import { assertBetweenTurns } from './profile-switch.js';
import { holdCheckout, recordInterruptedRestore, recordRestoredFiles } from './restore-record.js';
import { isEndedState, type ManagerState, type SessionRecord } from './types.js';
import { assertUnmanagedSession } from './worker-lifecycle.js';

const refuse = (code: 'INVALID_PARAMS' | 'NATIVE_SESSION_BUSY' | 'NOT_FOUND', message: string) =>
  Object.assign(new Error(message), { code });

/** Whether `cwd` is in the checkout at `root`, and not in another one nested under it. */
async function inCheckout(cwd: string, root: string): Promise<boolean> {
  // A folder that is gone is compared as written.
  const real = await realpath(cwd).catch(() => cwd);
  if (!isWithin(root, real)) return false;
  return git(real, ['rev-parse', '--show-toplevel']).then(
    (top) => top.trim() === root,
    // Unreadable: it counts as this checkout, so the restore is refused.
    () => true,
  );
}

/** Refuses while another session of this host, of any owner, is open in the same checkout. */
async function assertSoleSession(
  state: ManagerState,
  record: SessionRecord,
  root: string,
): Promise<void> {
  const folders = new Map<string, SessionRecord>();
  for (const other of state.sessions.values())
    if (other !== record && !(isEndedState(other.info.state) && other.info.processStopped))
      folders.set(other.info.cwd, other);
  for (const [cwd, other] of folders)
    if (await inCheckout(cwd, root))
      throw refuse(
        'NATIVE_SESSION_BUSY',
        `Another open session (${other.info.name ?? other.info.id.slice(0, 8)}) uses this checkout, so its files stay as they are. Close it first, or start chats in a new worktree.`,
      );
}

/** Journals what the restore is about to write first, so a host that dies meanwhile can be undone. */
async function writeFiles(
  state: ManagerState,
  record: SessionRecord,
  checkpoints: NativeCheckpoints,
  from: string,
  data: NativeFilesRestoredData,
): Promise<NativeFileRestore | undefined> {
  const before = record.fileRestore;
  let restored: NativeFileRestore | undefined;
  try {
    restored = await checkpoints.restore(from, (changes) => {
      record.fileRestore = { ...before, writing: { ...data, changes } };
      persistRecord(state, record);
    });
    return restored;
  } finally {
    // It was refused or changed nothing, so there is nothing to undo.
    if (!restored?.changes.files.length) {
      record.fileRestore = before;
      persistRecord(state, record);
    }
  }
}

/**
 * Puts the working tree's files back as they were before a turn, or undoes an earlier restore:
 * `sequence` names the `turn.changes` or `files.restored` event. Messages sent meanwhile queue.
 */
export async function restoreSessionFiles(
  state: ManagerState,
  owner: string,
  id: string,
  sequence: number,
): Promise<NativeSessionRestoreFilesResult> {
  assertAdmissionOpen(state);
  const record = ownedRecord(state, owner, id);
  assertUnmanagedSession(state, owner, id);
  assertBetweenTurns(record, 'restoring files');
  if (activeSubagentSummary(record.analytics, record.info.state).activeSubagentCount)
    throw refuse('NATIVE_SESSION_BUSY', 'Wait for the running subagents before restoring files');
  const event =
    sequence <= eventCount(record)
      ? eventPage(record, sequence - 1, eventCount(record), 1)[0]
      : undefined;
  const undo = event?.type === 'files.restored';
  const from = undo || event?.type === 'turn.changes' ? event?.changes?.from : undefined;
  if (!from) throw refuse('INVALID_PARAMS', 'That event has no files to restore');
  const data: NativeFilesRestoredData = { sequence, ...(undo ? { undo } : {}) };
  let release: (() => void) | undefined;
  record.sending = true;
  try {
    // One this host could not journal comes first.
    recordInterruptedRestore(state, record);
    const checkpoints = await checkpointsOf(state, record);
    if (!checkpoints) throw refuse('INVALID_PARAMS', 'This session is not in a Git working tree');
    // From here on a session that starts in this checkout waits for the restore.
    release = holdCheckout(state, checkpoints.root);
    if (!release)
      throw refuse('NATIVE_SESSION_BUSY', 'Another session is restoring files in this checkout');
    await assertSoleSession(state, record, checkpoints.root);
    const restored = await writeFiles(state, record, checkpoints, from, data);
    if (!restored) throw refuse('NOT_FOUND', "This turn's files are no longer retained");
    const { changes, incomplete } = restored;
    if (!changes.files.length)
      throw refuse(
        'INVALID_PARAMS',
        incomplete ? 'No file could be put back' : 'The files are already as they were then',
      );
    recordRestoredFiles(state, record, { ...data, ...(incomplete ? { incomplete } : {}) }, changes);
    return { session: snapshotSession(record), changes };
  } finally {
    release?.();
    record.sending = false;
    state.scheduleQueuedInput(record);
  }
}
