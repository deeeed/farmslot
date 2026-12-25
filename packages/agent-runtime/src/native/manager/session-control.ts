import { createHash } from 'node:crypto';

import {
  hasNativeSessionAnalyticsAccumulatorData,
  type NativeApprovalMode,
  type NativeCommandObservation,
  type NativeContextCompactionRecord,
  type NativeContextCompactionRequest,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  type NativeSessionSummary,
  nativeSessionSummary,
  normalizeNativeSessionName,
} from '@farmslot/protocol';

import { buildWorkerCompactionEvent } from '../compaction-events.js';

import { assertAccountCurrent, assertAdmissionOpen } from './admission.js';
import { toPassiveCommandReceipt, toPublicCommandReceipt } from './command-receipts.js';
import { openConversation, snapshotSession } from './conversation-view.js';
import { flushDeltas } from './delta-batch.js';
import { eventCount, eventPage } from './event-window.js';
import { appendSessionEvent } from './events.js';
import { ensureWindow, persistRecord, sessionRecord } from './journal.js';
import { flushJournal } from './journal-flush.js';
import { ownedRecord, reconcileMissingProcess } from './process-liveness.js';
import { isActivelyQueuedForGeneration } from './queued-controls.js';
import { dormantEventPage, dormantWindows, turnPage } from './turn-window.js';
import { isSettledState, type ManagerState, type SessionRecord } from './types.js';
import { waitingSince } from './waiting-since.js';
import { assertUnmanagedSession, assertWorkerLease } from './worker-lifecycle.js';

export function inspectSession(state: ManagerState, owner: string, id: string): NativeSessionInfo {
  return snapshotSession(sessionRecord(state, owner, id));
}

export function commandStatus(
  state: ManagerState,
  owner: string,
  id: string,
  commandId: string,
): NativeCommandObservation {
  const record = sessionRecord(state, owner, id);
  const command = record.commands.get(commandId);
  if (!command) return { session: snapshotSession(record) };
  return {
    session: snapshotSession(record),
    receipt: structuredClone(toPassiveCommandReceipt(command)),
  };
}

/** Command acceptance observes receipt metadata, never a transcript read or a retry. */
export function waitCommandStatus(
  state: ManagerState,
  owner: string,
  id: string,
  commandId: string,
  signal: AbortSignal,
): Promise<NativeCommandObservation> {
  const journal = openConversation(state, sessionRecord(state, owner, id));
  return new Promise((resolve, reject) => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unlisten = () => {};
    const cleanup = () => {
      stopped = true;
      unlisten();
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    };
    const abort = () => {
      cleanup();
      reject(new Error('Native command observation connection closed'));
    };
    const sample = (deadline = false) => {
      if (stopped) return;
      let observed: NativeCommandObservation;
      try {
        observed = commandStatus(state, owner, id, commandId);
      } catch (error) {
        // Thrown from the timer it would stop the host, and from the listener an append.
        cleanup();
        reject(error);
        return;
      }
      if (
        deadline ||
        observed.receipt?.accepted ||
        ['failed', 'unknown'].includes(observed.receipt?.state ?? '') ||
        ['closed', 'failed'].includes(observed.session.state)
      ) {
        cleanup();
        resolve(observed);
      }
    };
    unlisten = journal.listen(() => sample());
    signal.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => sample(true), 30_000);
    if (signal.aborted) abort();
    else sample();
  });
}

// The queue index outlives the bounded receipt window. Never hydrate a journal for a count.
function queuedCount(record: SessionRecord): number {
  let count = 0;
  for (const command of record.commands.queuedValues()) {
    if (isActivelyQueuedForGeneration(record, command)) count++;
  }
  return count;
}

interface SettledRow {
  info: SessionRecord['info'];
  persisted: unknown;
  analytics: SessionRecord['analytics'];
  workerLeaseError: SessionRecord['workerLeaseError'];
  reservationError: SessionRecord['reservationError'];
  row: NativeSessionSummary;
}
/**
 * A settled session's row changes only when its record is persisted again (rename, resume) or
 * hydrated, and each of those replaces its persisted snapshot. A dormant record has none until
 * hydration, but upgrading its summary replaces its info. Either way the row is computed once per change, not on every list. An edit to a
 * settled record's info that is never persisted would keep serving the stale row.
 */
const settledRows = new WeakMap<SessionRecord, SettledRow>();

function settledRow(state: ManagerState, record: SessionRecord): NativeSessionSummary {
  const key = {
    info: record.info,
    persisted: state.persisted.get(record),
    analytics: record.analytics,
    workerLeaseError: record.workerLeaseError,
    reservationError: record.reservationError,
  };
  const cached = settledRows.get(record);
  if (
    cached &&
    cached.info === key.info &&
    cached.persisted === key.persisted &&
    cached.analytics === key.analytics &&
    cached.workerLeaseError === key.workerLeaseError &&
    cached.reservationError === key.reservationError
  )
    return cached.row;
  const row = nativeSessionSummary(snapshotSession(record));
  // A retained summary cannot attest to the current journal's queue.
  if (state.dormant.has(record)) delete row.queuedCount;
  else row.queuedCount = queuedCount(record);
  settledRows.set(record, { ...key, row });
  return row;
}

export function listSessions(
  state: ManagerState,
  owner: string,
  id?: string,
): NativeSessionSummary[] {
  const rows: NativeSessionSummary[] = [];
  const one = id === undefined ? undefined : state.sessions.get(id);
  for (const record of id === undefined ? state.sessions.values() : one ? [one] : []) {
    if (record.info.ownerPrincipalId !== owner) continue;
    if (isSettledState(record.info, record.pendingRequests.size)) {
      rows.push(settledRow(state, record));
      continue;
    }
    reconcileMissingProcess(state, record, state.processObservations);
    rows.push(
      nativeSessionSummary({
        ...snapshotSession(record),
        ...waitingSince(record),
        queuedCount: queuedCount(record),
      }),
    );
  }
  return rows;
}

/**
 * A dormant session's page comes from its journal, except the first one of a session with queued
 * input: opening that replays it, and only then does its row list the count.
 */
function pagesFromJournal(state: ManagerState, record: SessionRecord, file: string, after: number) {
  if (after) return true;
  ensureWindow(state, record, file);
  return !dormantWindows.get(record)?.queuedCount;
}

export function readSession(
  state: ManagerState,
  owner: string,
  id: string,
  after = 0,
  limit = 200,
): NativeSessionReadResult {
  const candidate = state.sessions.get(id);
  const file = candidate && state.dormant.get(candidate);
  if (
    candidate &&
    candidate.info.ownerPrincipalId === owner &&
    !candidate.info.workerManaged &&
    (limit < 0 || (file && !after && limit === 1))
  ) {
    if (!Number.isSafeInteger(limit)) throw new Error('Invalid native event limit');
    if (file) ensureWindow(state, candidate, file);
    else {
      flushDeltas(candidate);
      reconcileMissingProcess(state, candidate, state.processObservations);
      flushJournal(candidate);
    }
    const { queuedCount, ...page } = turnPage(candidate, file, after, limit < 0 ? -limit : 0);
    return {
      ...page,
      session: { ...snapshotSession(candidate), queuedCount },
      pendingRequests: [...candidate.pendingRequests.values()],
    };
  }
  if (
    candidate &&
    file &&
    candidate.info.ownerPrincipalId === owner &&
    !candidate.info.workerManaged &&
    pagesFromJournal(state, candidate, file, after)
  ) {
    // A page of a dormant session reads its slice from the journal's seek index; replaying
    // the whole journal for it would block the host on a long session.
    ensureWindow(state, candidate, file);
    const { queuedCount, analytics, eventWindow, ...page } = dormantEventPage(
      candidate,
      file,
      after,
      limit,
    );
    return {
      ...page,
      // An older summary has no live usage of its own; the window's analytics carry it.
      session: {
        ...snapshotSession({ ...candidate, analytics, eventWindow }),
        queuedCount,
      },
      pendingRequests: [...candidate.pendingRequests.values()],
      ...(hasNativeSessionAnalyticsAccumulatorData(analytics)
        ? { analytics: structuredClone(analytics) }
        : {}),
    };
  }
  const record = ownedRecord(state, owner, id, state.processObservations);
  flushJournal(record);
  const count = eventCount(record);
  if (!Number.isSafeInteger(after) || after < 0 || after > count)
    throw new Error('Invalid native event cursor');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
    throw new Error('Invalid native event limit');
  const events = eventPage(record, after, count, limit);
  return {
    session: { ...snapshotSession(record), queuedCount: queuedCount(record) },
    events,
    cursor: after + events.length,
    hasMore: after + events.length < count,
    // Keep receipt history across leases. Only active standalone inputs expose previews.
    commands: Array.from(record.commands.recentValues(), (command) =>
      !record.info.workerManaged && isActivelyQueuedForGeneration(record, command)
        ? toPublicCommandReceipt(command)
        : toPassiveCommandReceipt(command),
    ),
    pendingRequests: [...record.pendingRequests.values()],
    ...(hasNativeSessionAnalyticsAccumulatorData(record.analytics)
      ? { analytics: structuredClone(record.analytics) }
      : {}),
  };
}

export function readWorkerSession(
  state: ManagerState,
  owner: string,
  id: string,
  leaseId: string,
  after?: number,
  limit?: number,
  generation?: string,
) {
  const record = ownedRecord(state, owner, id, state.processObservations);
  flushJournal(record);
  if (record.workerLeaseError) throw record.workerLeaseError;
  const result = record.workerHistory.read(
    leaseId,
    (start, end, pageLimit) => eventPage(record, start, end, pageLimit),
    [...record.pendingRequests.values()],
    after,
    limit,
    generation,
  );
  return {
    ...result,
    session: snapshotSession({
      ...record,
      info: result.session,
      analytics: result.analytics,
      context:
        result.session.workerLeaseId === record.info.workerLeaseId &&
        result.session.generation === record.info.generation
          ? record.context
          : undefined,
    }),
  };
}

export function findActiveSessionByName(
  state: ManagerState,
  owner: string,
  name: string,
  excludeSessionId?: string,
): SessionRecord | undefined {
  for (const candidate of state.sessions.values()) {
    if (state.archived.has(candidate)) continue;
    if (candidate.info.ownerPrincipalId !== owner) continue;
    if (candidate.info.workerManaged) continue;
    if (candidate.info.id === excludeSessionId) continue;
    if (candidate.info.state === 'closed' || candidate.info.state === 'failed') continue;
    if (candidate.info.name === name) return candidate;
  }
  return undefined;
}

export function assertUniqueActiveName(
  state: ManagerState,
  owner: string,
  name: string,
  excludeSessionId?: string,
): void {
  const colliding = findActiveSessionByName(state, owner, name, excludeSessionId);
  if (colliding) {
    throw Object.assign(
      new Error(`Session name "${name}" is already in use by active session ${colliding.info.id}`),
      { code: 'INVALID_PARAMS' },
    );
  }
}

export function renameSession(
  state: ManagerState,
  owner: string,
  id: string,
  rawName: string | null,
): NativeSessionInfo {
  const record = ownedRecord(state, owner, id);
  assertUnmanagedSession(state, owner, id);
  const parsed = normalizeNativeSessionName(rawName);
  if (!parsed.ok) throw Object.assign(new Error(parsed.error), { code: 'INVALID_PARAMS' });
  const previousName = record.info.name;
  if (parsed.name !== undefined) {
    assertUniqueActiveName(state, owner, parsed.name, id);
    record.info.name = parsed.name;
  } else {
    delete record.info.name;
  }
  try {
    persistRecord(state, record);
  } catch (error) {
    // Restore previous in-memory name if persistence failed before committing.
    if (previousName !== undefined) record.info.name = previousName;
    else delete record.info.name;
    throw error;
  }
  return snapshotSession(record);
}

function hasPendingGenerationCommands(record: SessionRecord, generation: string): boolean {
  return [...record.commands.values()].some(
    (command) =>
      command.generation === generation &&
      ['pending', 'unknown', 'accepted'].includes(command.state),
  );
}

export async function setSessionApprovalMode(
  state: ManagerState,
  owner: string,
  id: string,
  mode: NativeApprovalMode,
): Promise<NativeSessionInfo> {
  assertAdmissionOpen(state);
  if (mode !== 'ask' && mode !== 'bypass') throw new Error('Unknown native approval mode');
  const record = ownedRecord(state, owner, id);
  assertUnmanagedSession(state, owner, id);
  if (
    !record.adapter?.setApprovalMode ||
    record.info.state !== 'idle' ||
    record.sending ||
    record.configuring ||
    record.compacting ||
    record.pendingRequests.size ||
    hasPendingGenerationCommands(record, record.info.generation)
  )
    throw new Error('Wait for an idle session with no pending input before changing approvals');
  record.configuring = true;
  record.info.approvalModePending = mode;
  try {
    // Write intent before the native setting. A lost acknowledgement must never send under
    // a policy different from the one displayed; an explicit idempotent setter can confirm it.
    persistRecord(state, record);
    await record.adapter.setApprovalMode(mode);
    record.info.approvalMode = mode;
    delete record.info.approvalModePending;
    persistRecord(state, record);
    return snapshotSession(record);
  } finally {
    record.configuring = false;
  }
}

function findExistingCompaction(
  record: SessionRecord,
  request: NativeContextCompactionRequest,
  focusSha256: string,
): NativeContextCompactionRecord | undefined {
  const existing = record.info.contextCompactions?.find(
    (row) => row.operationId === request.operationId,
  );
  if (!existing) return undefined;
  if (
    existing.lineageId !== request.lineageId ||
    existing.packetDigest !== request.packetDigest ||
    existing.nativeSessionId !== request.nativeSessionId ||
    existing.focusSha256 !== focusSha256
  )
    throw new Error('Compaction operation identity changed');
  return structuredClone(existing);
}

export async function compactWorkerSession(
  state: ManagerState,
  owner: string,
  id: string,
  generation: string,
  leaseId: string,
  request: NativeContextCompactionRequest,
): Promise<NativeContextCompactionRecord> {
  assertAdmissionOpen(state);
  assertWorkerLease(state, owner, id, generation, leaseId);
  const record = ownedRecord(state, owner, id);
  assertAccountCurrent(record);
  if (record.info.nativeSessionId !== request.nativeSessionId)
    throw new Error('Compaction must preserve the exact provider session');
  const focusSha256 = createHash('sha256').update(request.focus).digest('hex');
  const existing = findExistingCompaction(record, request, focusSha256);
  if (existing) return existing;
  if (
    !record.adapter ||
    record.info.state !== 'idle' ||
    record.sending ||
    record.compacting ||
    record.configuring ||
    record.pendingRequests.size ||
    hasPendingGenerationCommands(record, generation)
  )
    throw new Error('Compaction requires an idle owned worker without pending input');
  const result: NativeContextCompactionRecord = {
    operationId: request.operationId,
    lineageId: request.lineageId,
    packetDigest: request.packetDigest,
    nativeSessionId: request.nativeSessionId,
    focusSha256,
    requestedAt: new Date().toISOString(),
    status: 'pending',
  };
  record.info.contextCompactions = [...(record.info.contextCompactions ?? []), result];
  if (!record.info.capabilities.contextCompaction || !record.adapter.compact) {
    result.status = 'unsupported';
    result.reason = 'Runner adapter has no structured context compaction capability';
    persistRecord(state, record);
    return structuredClone(result);
  }
  record.compacting = request.operationId;
  try {
    persistRecord(state, record);
    const evidence = await record.adapter.compact(request.focus);
    assertWorkerLease(state, owner, id, generation, leaseId, true);
    assertAccountCurrent(record);
    if (evidence.nativeSessionId !== request.nativeSessionId || !evidence.boundaryId)
      throw new Error('Compaction evidence belongs to another session');
    result.evidence = evidence;
    result.status = 'confirmed';
    persistRecord(state, record);
    appendSessionEvent(state, record, buildWorkerCompactionEvent(evidence));
  } catch (error) {
    // The provider may have compacted. Keep uncertainty; never resend this operation.
    assertWorkerLease(state, owner, id, generation, leaseId, true);
    result.status = 'unconfirmed';
    result.reason = error instanceof Error ? error.message : String(error);
    persistRecord(state, record);
  } finally {
    record.compacting = undefined;
  }
  return structuredClone(result);
}
