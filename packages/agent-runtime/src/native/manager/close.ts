import { NATIVE_CHECKPOINT_WAIT_MS } from '../checkpoint.js';

import { dropCheckpoints, finishTurnChanges } from './checkpoints.js';
import { appendSessionEvent } from './events.js';
import { persistRecord } from './journal.js';
import { ownedRecord } from './process-liveness.js';
import { stopSessionTaskWatch } from './session-task-watch.js';
import { isEndedState, type ManagerState, markClosed, type SessionRecord } from './types.js';

function cancelQueuedCommands(state: ManagerState, record: SessionRecord): void {
  for (const command of record.commands.values()) {
    if (command.queued) {
      command.queued = false;
      command.state = 'failed';
      command.outcome = 'interrupted';
    }
  }
  persistRecord(state, record);
}

function assertIdleForClose(record: SessionRecord): void {
  const hasQueuedOrPendingCommand = [...record.commands.values()].some(
    (command) => command.queued === true || command.state === 'pending',
  );
  if (
    record.info.state !== 'idle' ||
    record.pendingRequests.size > 0 ||
    hasQueuedOrPendingCommand ||
    Boolean(record.turnEnd)
  ) {
    throw Object.assign(
      new Error('Cannot close native session while a turn, request, or queued input is active'),
      { code: 'NATIVE_SESSION_BUSY' },
    );
  }
}

/**
 * Releases what a session whose runner has stopped still holds. Once it has ended it can be resumed
 * under the same ID, so nothing but its checkpoints is left to a wait.
 */
async function finishClose(state: ManagerState, record: SessionRecord): Promise<void> {
  stopSessionTaskWatch(state, record.info.id);
  cancelQueuedCommands(state, record);
  const appendEvent = (target: SessionRecord, event: Parameters<typeof appendSessionEvent>[2]) =>
    appendSessionEvent(state, target, event);
  if (!isEndedState(record.info.state)) appendEvent(record, { type: 'session.closed' });
  try {
    state.attachments.cleanupSession(record.info.id);
  } finally {
    await dropCheckpoints(state, record, (target, event) => {
      if (state.sessions.get(target.info.id) === target) appendEvent(target, event);
    });
  }
}

export async function closeSession(
  state: ManagerState,
  owner: string,
  id: string,
  options?: { ifIdle?: boolean },
): Promise<void> {
  const record = ownedRecord(state, owner, id);
  if (isEndedState(record.info.state)) {
    if (record.info.processPid && !record.info.processStopped)
      throw new Error('Native process cleanup is unconfirmed; close outcome is unknown');
    // Closing a stopped failed session ends it. Its error and its failed `session.closed` event stay
    // on record. A close whose own shutdown fails leaves it `failed`, for a second close to end.
    record.closedAfterEnd = true;
    markClosed(record.info);
    return finishClose(state, record);
  }
  if (options?.ifIdle) assertIdleForClose(record);
  record.info.state = 'closing';
  persistRecord(state, record);
  // The last turn's changes are reported before the session closes.
  if (record.turnEnd) await finishTurnChanges(record, Date.now() + NATIVE_CHECKPOINT_WAIT_MS);
  if (!record.adapter && record.startup) {
    record.startupAbort?.abort();
    try {
      await record.startup;
    } catch (error) {
      // Startup rejection is expected after cancellation only when the process
      // adapter has independently confirmed that its entire owned tree stopped.
      if (record.info.processStopped && isEndedState(record.info.state))
        return finishClose(state, record);
      throw error;
    }
  }
  const adapter = record.adapter ?? (await record.startup);
  await adapter?.close();
  if (record.info.processPid && !record.info.processStopped)
    throw new Error('Native process cleanup is unconfirmed; close outcome is unknown');
  return finishClose(state, record);
}
