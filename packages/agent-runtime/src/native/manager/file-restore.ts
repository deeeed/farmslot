import { realpath } from 'node:fs/promises';
import path from 'node:path';

import {
  activeSubagentSummary,
  type NativeFilesRestoredData,
  type NativeSessionRestoreFilesResult,
} from '@farmslot/protocol';

import { git } from '../workspace.js';

import { assertAdmissionOpen } from './admission.js';
import { checkpointsOf, noteRestoredFiles } from './checkpoints.js';
import { snapshotSession } from './conversation-view.js';
import { eventCount, eventPage } from './event-window.js';
import { appendSessionEvent } from './events.js';
import { ownedRecord } from './process-liveness.js';
import { assertBetweenTurns } from './profile-switch.js';
import { isEndedState, type ManagerState, type SessionRecord } from './types.js';
import { assertUnmanagedSession } from './worker-lifecycle.js';

const refuse = (code: 'INVALID_PARAMS' | 'NATIVE_SESSION_BUSY' | 'NOT_FOUND', message: string) =>
  Object.assign(new Error(message), { code });

/** Whether `cwd` is in the checkout at `root`, and not in another one nested under it. */
async function inCheckout(cwd: string, root: string): Promise<boolean> {
  // A folder that is gone is compared as written.
  const real = await realpath(cwd).catch(() => cwd);
  const relative = path.relative(root, real);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    return false;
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
  record.sending = true;
  try {
    const checkpoints = await checkpointsOf(state, record);
    if (!checkpoints) throw refuse('INVALID_PARAMS', 'This session is not in a Git working tree');
    await assertSoleSession(state, record, checkpoints.root);
    // Checked again right before the first write: a session may have opened meanwhile.
    const restored = await checkpoints.restore(from, () =>
      assertSoleSession(state, record, checkpoints.root),
    );
    if (!restored) throw refuse('NOT_FOUND', "This turn's files are no longer retained");
    const { changes, incomplete } = restored;
    if (!changes.files.length)
      throw refuse('INVALID_PARAMS', 'The files are already as they were then');
    const data: NativeFilesRestoredData = {
      sequence,
      ...(undo ? { undo } : {}),
      ...(incomplete ? { incomplete } : {}),
    };
    // One journal entry holds the event and what the agent is told next.
    noteRestoredFiles(record, changes);
    appendSessionEvent(state, record, { type: 'files.restored', changes, data: { ...data } });
    return { session: snapshotSession(record), changes };
  } finally {
    record.sending = false;
    state.scheduleQueuedInput(record);
  }
}
