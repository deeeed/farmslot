// What a chat's host knows about a turn that failed on a spent account.
import {
  NATIVE_SESSION_COMMAND_SUPERSEDED,
  type NativeSessionQuotaReading,
  type NativeSessionQuotaState,
} from '@farmslot/protocol';

import { claudeSeatDirectory, readSeatQuota } from '../account-quota.js';

import { ownedRecord } from './process-liveness.js';
import type { ManagerState, SessionRecord, StoredCommand } from './types.js';

function quotaState(record: SessionRecord): NativeSessionQuotaState {
  const { info } = record;
  let last: StoredCommand | undefined;
  let lastCompletedCommandId: string | undefined;
  for (const command of record.commands.values()) {
    last = command;
    if (command.outcome === 'completed') lastCompletedCommandId = command.commandId;
  }
  return {
    sessionId: info.id,
    runner: info.runner,
    accountContextId: info.accountContextId,
    state: info.state,
    pending: record.pendingRequests.size > 0 || !record.commands.queuedValues().next().done,
    ...(info.model ? { model: info.model } : {}),
    ...(info.effort ? { effort: info.effort } : {}),
    ...(info.profileId ? { profileId: info.profileId } : {}),
    ...(info.lastTurnStartedAt ? { lastTurnStartedAt: info.lastTurnStartedAt } : {}),
    ...(lastCompletedCommandId ? { lastCompletedCommandId } : {}),
    ...(last
      ? {
          lastCommand: {
            commandId: last.commandId,
            state: last.state,
            ...(last.outcome ? { outcome: last.outcome } : {}),
            ...(last.usageLimited === undefined ? {} : { usageLimited: last.usageLimited }),
          },
        }
      : {}),
  };
}

/**
 * The owner's idle chats whose last command failed, and every chat in `ids`. Task workers are
 * left out: their runs own recovery. Memory only; no journal, runner or provider is asked.
 */
export function listQuotaStates(
  state: ManagerState,
  owner: string,
  ids: readonly string[] = [],
): NativeSessionQuotaState[] {
  const wanted = new Set(ids);
  const rows: NativeSessionQuotaState[] = [];
  for (const record of state.sessions.values()) {
    const { info } = record;
    if (info.ownerPrincipalId !== owner || info.workerManaged) continue;
    if (!wanted.has(info.id) && info.state !== 'idle') continue;
    const row = quotaState(record);
    if (wanted.has(info.id) || row.lastCommand?.outcome === 'failed') rows.push(row);
  }
  return rows;
}

/** The newest known sample: this session's own, or one another session of its seat recorded. */
function recordedWindows(record: SessionRecord): NativeSessionQuotaReading['windows'] {
  const own = record.info.latestQuota;
  const seat =
    record.info.runner === 'claude'
      ? readSeatQuota('claude', record.context.claudeConfigDir || claudeSeatDirectory(process.env))
      : undefined;
  const newer = seat && (!own || Date.parse(seat.observedAt) > Date.parse(own.observedAt));
  return (newer ? seat : own)?.windows ?? [];
}

/** Reads quota under the session's own login, on the host that holds it. */
export async function readSessionQuota(
  state: ManagerState,
  owner: string,
  id: string,
): Promise<NativeSessionQuotaReading> {
  const record = ownedRecord(state, owner, id);
  if (record.info.workerManaged) throw new Error('Task workers have no chat quota');
  // Only a failed turn can be stopped on quota; any other chat asks nobody.
  const before = quotaState(record);
  if (before.lastCommand?.outcome !== 'failed') return { state: before, windows: [] };
  // Without a live runner nobody can say that use is allowed again, so a wake must not assume it.
  if (!record.adapter)
    return { state: before, windows: recordedWindows(record), ordinaryUsageAllowed: null };
  const live = await record.adapter.readQuota?.();
  // The state is taken after the read, so a reply sent meanwhile is already in it.
  return { state: quotaState(record), ...(live ?? { windows: recordedWindows(record) }) };
}

/**
 * Refuses a guarded message once another command came after the one it was written for. A repeat
 * of a message the host already has passes: its receipt answers it.
 */
export function assertLastCommand(
  state: ManagerState,
  owner: string,
  id: string,
  commandId: string,
  expected: string | undefined,
): void {
  if (expected === undefined) return;
  const { commands } = ownedRecord(state, owner, id);
  if (commands.has(commandId) || [...commands.keys()].at(-1) === expected) return;
  throw Object.assign(new Error('A newer message was sent to this chat; nothing was sent'), {
    code: NATIVE_SESSION_COMMAND_SUPERSEDED,
  });
}
