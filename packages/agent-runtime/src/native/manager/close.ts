import { join } from 'node:path';

import { NATIVE_CHECKPOINT_WAIT_MS } from '../checkpoint.js';

import { dropCheckpoints, finishTurnChanges } from './checkpoints.js';
import { appendSessionEvent } from './events.js';
import { persistRecord, writeSummary } from './journal.js';
import { ownedRecord } from './process-liveness.js';
import { stopSessionTaskWatch } from './session-task-watch.js';
import type { ManagerState, SessionRecord } from './types.js';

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

export async function closeSession(
  state: ManagerState,
  owner: string,
  id: string,
  options?: { ifIdle?: boolean },
): Promise<void> {
  const record = ownedRecord(state, owner, id);
  const appendEvent = (target: SessionRecord, event: Parameters<typeof appendSessionEvent>[2]) =>
    appendSessionEvent(state, target, event);
  if (record.info.state === 'closed' || record.info.state === 'failed') {
    stopSessionTaskWatch(state, id);
    if (record.info.processPid && !record.info.processStopped)
      throw new Error('Native process cleanup is unconfirmed; close outcome is unknown');
    // Closing a stopped failed session ends it. Its error and its failed `session.closed` event
    // stay, so the failure is still on record.
    record.info.state = 'closed';
    cancelQueuedCommands(state, record);
    await dropCheckpoints(state, record, appendEvent);
    writeSummary(state, record, join(state.root, `${record.info.id}.journal`));
    state.attachments.cleanupSession(record.info.id);
    return;
  }
  if (options?.ifIdle) assertIdleForClose(record);
  stopSessionTaskWatch(state, id);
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
      if (record.info.processStopped && ['closed', 'failed'].includes(record.info.state)) {
        cancelQueuedCommands(state, record);
        await dropCheckpoints(state, record, appendEvent);
        state.attachments.cleanupSession(record.info.id);
        return;
      }
      throw error;
    }
  }
  const adapter = record.adapter ?? (await record.startup);
  await adapter?.close();
  if (record.info.processPid && !record.info.processStopped)
    throw new Error('Native process cleanup is unconfirmed; close outcome is unknown');
  cancelQueuedCommands(state, record);
  if (!['closed', 'failed'].includes(ownedRecord(state, owner, id).info.state))
    appendSessionEvent(state, record, { type: 'session.closed' });
  await dropCheckpoints(state, record, appendEvent);
  state.attachments.cleanupSession(record.info.id);
}
