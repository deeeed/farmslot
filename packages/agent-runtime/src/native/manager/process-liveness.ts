import {
  alive,
  matchesProcess,
  processGroupId,
  processIdentityAlive,
  type ProcessMetadataCache,
  recordedProcessGroupAlive,
} from '../storage.js';

import { appendSessionEvent } from './events.js';
import { persistRecord, sessionRecord } from './journal.js';
import type { ManagerState, SessionRecord } from './types.js';

export const STOPPED_RECOVERY =
  'Native host stopped. Verify the old process group is stopped, then explicitly resume the saved native identity.';
/** Only for a session with `resumesOnInput` whose process is confirmed stopped. */
export const RESUMABLE_STOPPED_RECOVERY =
  'Native host stopped mid-turn. The old process is confirmed stopped. Send a message to resume the saved session in place.';

export function recordedLeaderAlive(
  record: SessionRecord,
  observations?: ProcessMetadataCache,
): boolean {
  const pid = record.info.processPid;
  if (!pid) return false;
  const identity = record.processes?.find((process) => process.pid === pid)?.identity;
  if (identity) return processIdentityAlive(pid, identity, observations);
  if (!record.info.processIdentity) return alive(pid);
  try {
    return matchesProcess(pid, record.info.processIdentity, observations);
  } catch (error) {
    const probe = error as { status?: number; code?: string };
    // Presence with unreadable identity blocks cleanup without breaking reads.
    if (probe.status === 1 || probe.code === 'EPERM' || probe.code === 'EACCES') return true;
    throw error;
  }
}

export function recordedGroupAlive(
  state: ManagerState,
  record: SessionRecord,
  observations?: ProcessMetadataCache,
): boolean {
  const pid = record.info.processPid;
  if (!pid) return false;
  const leader = record.processes?.find((process) => process.pid === pid);
  if (!recordedProcessGroupAlive(pid, leader?.identity, undefined, observations)) return false;
  // Positive attribution to another native generation distinguishes a reused
  // numeric group. Unknown groups still block; neither case receives a signal.
  for (const candidate of state.sessions.values()) {
    if (
      candidate === record ||
      candidate.info.generation === record.info.generation ||
      candidate.info.processPid !== pid ||
      candidate.info.processStopped ||
      !candidate.info.processIdentity
    )
      continue;
    try {
      if (!matchesProcess(pid, candidate.info.processIdentity, observations)) continue;
      const observedGroup = processGroupId(pid, observations);
      if (
        observedGroup === pid &&
        matchesProcess(pid, candidate.info.processIdentity, observations)
      )
        return false;
    } catch (error) {
      const probe = error as { status?: number; code?: string };
      if (probe.status === 1 || probe.code === 'EPERM' || probe.code === 'EACCES') continue;
      throw error;
    }
  }
  return true;
}

/**
 * Whether the leader, its group, a recorded child or a detached group that only the process owner
 * remembers still exists. Cached presence spares a passive read its `ps`; absence costs none.
 */
function processRemains(
  state: ManagerState,
  record: SessionRecord,
  observations?: ProcessMetadataCache,
): boolean {
  try {
    return (
      recordedLeaderAlive(record, observations) ||
      recordedGroupAlive(state, record, observations) ||
      record.processes?.some((child) =>
        processIdentityAlive(child.pid, child.identity, observations),
      ) === true ||
      record.detachedGroupsAlive?.(observations) === true
    );
  } catch (error) {
    // A `ps` that failed or timed out proves neither presence nor absence: the stop stays
    // unconfirmed and the next access probes again. Until its adapter ended this session was not
    // probed, so a busy host must not start to fail its reads and lists.
    const unreadable = error instanceof Error && ('code' in error || 'status' in error);
    if (record.adapterEnded && unreadable) return true;
    throw error;
  }
}

export function reconcileMissingProcess(
  state: ManagerState,
  record: SessionRecord,
  observations?: ProcessMetadataCache,
  { idle = false }: { idle?: boolean } = {},
): void {
  // A live adapter owns descendant cleanup. One that ended without confirming it (a failed `ps`,
  // say) never retries, so like a recovered journal it needs absence of all recorded processes.
  const adapterOwns = (record.adapter || record.startup) && !record.adapterEnded;
  if (
    !record.info.processPid ||
    record.info.processStopped ||
    adapterOwns ||
    processRemains(state, record, observations)
  )
    return;
  if (!record.processes) {
    record.info.error ??=
      'Native worker process is missing; descendant cleanup evidence is unavailable.';
    persistRecord(state, record);
    return;
  }
  // Cached presence is enough for a passive read. Declaring cleanup complete is
  // authoritative, so recheck every identity without observations first.
  if (processRemains(state, record)) return;
  record.info.processStopped = true;
  if (record.info.resumesOnInput && record.info.recovery === STOPPED_RECOVERY)
    record.info.recovery = RESUMABLE_STOPPED_RECOVERY;
  delete record.adapter;
  delete record.startup;
  delete record.detachedGroupsAlive;
  if (idle) {
    appendSessionEvent(state, record, {
      type: 'session.closed',
      data: { processStopped: true, processStopReason: 'process-missing' },
    });
    return;
  }
  record.info.error ??= 'Native worker process is missing; its exit was not observed.';
  appendSessionEvent(state, record, {
    type: 'session.closed',
    status: 'failed',
    data: {
      processStopped: true,
      processStopReason: 'process-missing',
      error: record.info.error,
    },
  });
}

export function ownedRecord(
  state: ManagerState,
  owner: string,
  id: string,
  observations?: ProcessMetadataCache,
): SessionRecord {
  const record = sessionRecord(state, owner, id);
  reconcileMissingProcess(state, record, observations);
  return record;
}
