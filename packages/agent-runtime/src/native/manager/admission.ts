import { assertNativeProfileCurrent } from '../account-profiles.js';
import { NATIVE_HOST_VERSION_SKEW } from '../host-unavailable.js';

import { IDLE_RUNNER_FENCE_MS, type ManagerState, type SessionRecord } from './types.js';

function hasQueuedCommand(record: SessionRecord): boolean {
  for (const command of record.commands.values()) {
    if (command.queued && command.generation === record.info.generation) return true;
  }
  return false;
}

/** Atomically fence new admissions only when no live or pre-reservation work exists. */
export function prepareUpgrade(state: ManagerState): boolean {
  if (state.pendingAdmissions) return false;
  for (const record of state.sessions.values())
    if (
      !record.info.processStopped ||
      record.sending ||
      record.configuring ||
      record.compacting ||
      record.turnEnd ||
      record.pendingRequests.size ||
      hasQueuedCommand(record)
    )
      return false;
  state.upgradePrepared = true;
  // This fence holds for good: an earlier idle-runner fence must not lift it.
  clearTimeout(state.idleRunnerFence);
  state.idleRunnerFence = undefined;
  return true;
}

function idleUpgradeBusyReason(record: SessionRecord): string | undefined {
  if (record.info.state !== 'idle') return record.info.state;
  if (record.sending) return 'sending';
  if (record.configuring) return 'configuring';
  if (record.compacting) return 'compacting';
  if (record.turnEnd) return 'finishing a turn';
  if (record.pendingRequests.size) return 'waiting on a request';
  if (hasQueuedCommand(record)) return 'queued input pending';
  if (record.info.approvalModePending) return 'approval mode change pending';
  return undefined;
}

/**
 * Fence admissions and new input for a refresh that stops idle runners too: a live runner
 * whose session is idle, with nothing being sent, configured, compacted, finished or asked,
 * doesn't block it; the supervisor's cleanup stops that runner. Returns the busy sessions
 * and fences only when there are none.
 */
export function prepareIdleRunnerUpgrade(state: ManagerState): string[] {
  // Already fenced for good (every runner stopped): nothing to add, and no timer may lift it.
  if (state.upgradePrepared && !state.idleRunnerFence) return [];
  const busy: string[] = [];
  if (state.pendingAdmissions) busy.push(`${state.pendingAdmissions} launch(es) starting`);
  for (const record of state.sessions.values()) {
    if (record.info.processStopped) continue;
    const reason = idleUpgradeBusyReason(record);
    if (reason) busy.push(`${record.info.id} (${reason})`);
  }
  if (!busy.length) {
    state.upgradePrepared = true;
    // The supervisor's stop follows at once. If it never comes (the stop failed, or the
    // service that fenced died), the fence lifts so the idle sessions take input again.
    clearTimeout(state.idleRunnerFence);
    state.idleRunnerFence = setTimeout(() => {
      state.idleRunnerFence = undefined;
      state.upgradePrepared = false;
    }, IDLE_RUNNER_FENCE_MS);
    state.idleRunnerFence.unref();
  }
  return busy;
}

export function assertAdmissionOpen(state: ManagerState): void {
  if (state.upgradePrepared)
    throw Object.assign(
      new Error(
        'Native host is fenced for a runtime upgrade; new launches and input are blocked while it refreshes',
      ),
      { code: NATIVE_HOST_VERSION_SKEW },
    );
}

export async function admit<T>(state: ManagerState, operation: () => Promise<T>): Promise<T> {
  assertAdmissionOpen(state);
  state.pendingAdmissions += 1;
  try {
    return await operation();
  } finally {
    state.pendingAdmissions -= 1;
  }
}

export function assertAccountCurrent(record: SessionRecord): void {
  if (record.info.approvalModePending)
    throw new Error('Approval mode is unconfirmed; set it again before sending input');
  if (!record.info.profileId) return;
  assertNativeProfileCurrent({
    id: record.info.profileId,
    runner: record.info.runner,
    directory: record.context.profileDirectory,
    accountContextId: record.info.accountContextId,
    state: 'active',
  });
}
