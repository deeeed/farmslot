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

export function reconcileMissingProcess(
  state: ManagerState,
  record: SessionRecord,
  observations?: ProcessMetadataCache,
  { idle = false }: { idle?: boolean } = {},
): void {
  const pid = record.info.processPid;
  // A live adapter owns descendant cleanup. A recovered journal has no
  // adapter and needs absence of both the recorded PID and its group.
  if (
    !pid ||
    record.info.processStopped ||
    record.adapter ||
    record.startup ||
    recordedLeaderAlive(record, observations) ||
    recordedGroupAlive(state, record, observations)
  )
    return;
  const recorded = record.processes;
  if (!recorded) {
    record.info.error ??=
      'Native worker process is missing; descendant cleanup evidence is unavailable.';
    persistRecord(state, record);
    return;
  }
  // Cached presence is enough for a passive read. Declaring cleanup complete is
  // authoritative, so recheck every identity without observations first.
  if (
    recordedLeaderAlive(record) ||
    recordedGroupAlive(state, record) ||
    recorded.some((child) => processIdentityAlive(child.pid, child.identity))
  )
    return;
  record.info.processStopped = true;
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
