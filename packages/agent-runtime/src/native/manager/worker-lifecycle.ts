import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { effectiveModelQuestions } from '../model-questions.js';
import { durableWrite, privateDirectory, processIdentityAlive, readJson } from '../storage.js';
import {
  type NativeWorkerCancelResult,
  type NativeWorkerFilesystemPolicy,
  type NativeWorkerLaunch,
  nativeWorkerLaunchDigest,
  nativeWorkerLaunchMatchesDigest,
  validateNativeWorkerFilesystemPolicy,
} from '../worker-launch.js';

import { assertAdmissionOpen } from './admission.js';
import { closeSession } from './close.js';
import { snapshotSession } from './conversation-view.js';
import { flushDeltas } from './delta-batch.js';
import { appendSessionEvent } from './events.js';
import { persistRecord } from './journal.js';
import { hydrateRecord } from './journal-replay.js';
import { ownedRecord, recordedGroupAlive, recordedLeaderAlive } from './process-liveness.js';
import { type ManagerState, type SessionRecord, UUID_PATTERN } from './types.js';

export function assertWorkerLease(
  state: ManagerState,
  owner: string,
  id: string,
  generation: string,
  leaseId: string,
  closing = false,
): void {
  const record = ownedRecord(state, owner, id);
  if (record.info.generation !== generation || record.info.workerLeaseId !== leaseId)
    throw new Error('Native worker generation or task lease changed');
  if (record.workerLeaseError && !closing) throw record.workerLeaseError;
}

/** Standalone input only: a worker's input carries its run context, generation and lease. */
export function assertUnmanagedSession(state: ManagerState, owner: string, id: string): void {
  if (ownedRecord(state, owner, id, state.processObservations).info.workerManaged)
    throw new Error('Native worker input requires its run context, generation and task lease');
}

/** Closing a continued chat does not return its runner history to the worker. */
export function assertWorkerNotContinued(state: ManagerState, id: string): void {
  for (const record of state.sessions.values())
    if (record.context.continuedFrom === id)
      throw new Error('Worker conversation was continued in Chat');
}

export function assertWorkerNotCancelled(state: Pick<ManagerState, 'root'>, id: string): void {
  if (existsSync(join(state.root, 'cancelled-workers', `${id}.json`)))
    throw new Error('Native worker reservation was cancelled before launch');
}

export function resumeCancellationPath(
  state: Pick<ManagerState, 'root'>,
  id: string,
  leaseId: string,
  commandId: string,
): string {
  if (!commandId.trim()) throw new Error('Native recovery command ID is required');
  const key = createHash('sha256')
    .update(JSON.stringify([id, leaseId, commandId]))
    .digest('hex');
  return join(state.root, 'cancelled-resumes', `${key}.json`);
}

/** Matching the legacy full launch is the only authority to upgrade its journal digest. */
export function upgradeWorkerLaunchDigest(
  state: ManagerState,
  record: SessionRecord,
  launch: NativeWorkerLaunch,
): void {
  const digest = nativeWorkerLaunchDigest(launch);
  if (record.context.workerLaunchDigest === digest) return;
  record.context.workerLaunchDigest = digest;
  try {
    persistRecord(state, record);
  } catch (error) {
    record.workerLeaseError = error instanceof Error ? error : new Error(String(error));
    throw error;
  }
}

export async function closeWorker(
  state: ManagerState,
  owner: string,
  id: string,
  generation: string,
  leaseId: string,
  /** Close only between turns, while this failed command is still the worker's last input. */
  ifFailedCommandId?: string,
): Promise<NativeSessionInfo> {
  assertWorkerLease(state, owner, id, generation, leaseId, true);
  const record = ownedRecord(state, owner, id);
  // No await before `closing` is set, so no input can land between these checks and the close.
  if (ifFailedCommandId !== undefined) {
    const last = [...record.commands.values()].at(-1);
    if (last?.commandId !== ifFailedCommandId || last.outcome !== 'failed')
      throw new Error('The worker took new input; its account stays as it is');
  }
  await closeSession(state, owner, id, { ifIdle: ifFailedCommandId !== undefined });
  return snapshotSession(record);
}

/** Explicit operator attestation covers legacy journals without descendant evidence. */
export async function confirmWorkerStopped(
  state: ManagerState,
  owner: string,
  id: string,
  generation: string,
  leaseId: string,
): Promise<NativeSessionInfo> {
  assertWorkerLease(state, owner, id, generation, leaseId, true);
  const record = ownedRecord(state, owner, id);
  if (record.info.processStopped) return snapshotSession(record);
  const adapter = record.adapter;
  const absent = 'Stop confirmation requires an absent native process and process group';
  const terminal = () =>
    !!record.info.processPid && ['closed', 'failed'].includes(record.info.state);
  if (!terminal()) throw new Error(absent);
  if (adapter || record.startup) {
    // Only the process owner has the descendants discovered during termination.
    const observedExit =
      typeof record.info.exitCode === 'number' || typeof record.info.signal === 'string';
    if (!observedExit || !(await adapter?.verifyStoppedProcessTree?.())) throw new Error(absent);
    assertWorkerLease(state, owner, id, generation, leaseId, true);
    if (ownedRecord(state, owner, id) !== record) throw new Error(absent);
    if (record.info.processStopped) return snapshotSession(record);
    if (record.adapter !== adapter || !terminal()) throw new Error(absent);
  }
  if (recordedLeaderAlive(record) || recordedGroupAlive(state, record)) throw new Error(absent);
  if (record.processes?.some((child) => processIdentityAlive(child.pid, child.identity)))
    throw new Error('An observed native descendant is still alive; stop confirmation is refused');
  appendSessionEvent(state, record, {
    type: 'session.closed',
    status: 'failed',
    text: 'Operator confirmed the missing native worker and its descendants are stopped',
    data: {
      processStopped: true,
      processStopReason: 'process-missing-attested',
      error: record.info.error,
    },
  });
  return snapshotSession(record);
}

function fenceResumeCancellation(
  state: ManagerState,
  owner: string,
  id: string,
  leaseId: string,
  generation: string | undefined,
  resumeCommandId: string,
  record: SessionRecord | undefined,
): NativeWorkerCancelResult | undefined {
  if (!generation) throw new Error('Native recovery cancellation requires its source generation');
  if (!record || record.info.ownerPrincipalId !== owner || record.info.workerLeaseId !== leaseId)
    throw new Error('Native recovery cancellation ownership changed');
  // Keep every operation fence. A later explicit recovery uses a different ID,
  // but must never make an older delayed request launchable again.
  privateDirectory(join(state.root, 'cancelled-resumes'));
  durableWrite(resumeCancellationPath(state, id, leaseId, resumeCommandId), { owner });
  if (record.info.generation !== generation)
    return {
      cancelled: false,
      reason: 'generation-changed',
      sessionId: id,
      leaseId,
      generation: record.info.generation,
    };
  return undefined;
}

function claimHandoffCancellationLease(
  state: ManagerState,
  owner: string,
  leaseId: string,
  generation: string | undefined,
  sourceLeaseId: string,
  record: SessionRecord | undefined,
): void {
  if (!generation || !UUID_PATTERN.test(sourceLeaseId) || sourceLeaseId === leaseId)
    throw new Error('Native handoff cancellation requires an exact source lease and generation');
  if (record?.info.workerLeaseId !== sourceLeaseId) return;
  if (record.info.ownerPrincipalId !== owner || record.info.generation !== generation)
    throw new Error('Native handoff cancellation ownership changed');
  // Claim the reserved successor lease before stopping. A delayed transfer to
  // that lease now observes the same closed record; stale source commands fail.
  record.workerHistory.assertNewLease(leaseId);
  flushDeltas(record);
  record.info.workerLeaseId = leaseId;
  try {
    persistRecord(state, record);
  } catch (error) {
    record.workerLeaseError = error as Error;
    throw error;
  }
}

interface WorkerCancelMarker {
  owner: string;
  leaseId: string;
  generation?: string;
  stoppedAt?: string;
}

function assertCancellationRecordOwnership(
  owner: string,
  leaseId: string,
  generation: string | undefined,
  marker: WorkerCancelMarker | undefined,
  record: SessionRecord | undefined,
): void {
  if (record) {
    if (
      record.info.ownerPrincipalId !== owner ||
      record.info.workerLeaseId !== leaseId ||
      (generation !== undefined && record.info.generation !== generation)
    )
      throw new Error('Native worker cancellation ownership changed');
  } else if (generation && !marker) {
    throw new Error('Known native worker session is unavailable; stop cannot be confirmed');
  }
}

function reconcileStoppedHandoffMarker(
  markerPath: string,
  marker: WorkerCancelMarker | undefined,
  owner: string,
  id: string,
  leaseId: string,
  generation: string | undefined,
  sourceLeaseId: string | undefined,
  record: SessionRecord | undefined,
): NativeWorkerCancelResult | undefined {
  if (
    record ||
    sourceLeaseId === undefined ||
    !marker?.stoppedAt ||
    marker.owner !== owner ||
    marker.leaseId !== sourceLeaseId ||
    (generation && marker.generation !== generation)
  )
    return undefined;
  const cancelledGeneration = generation ?? marker.generation;
  durableWrite(markerPath, {
    owner,
    leaseId,
    generation: cancelledGeneration,
    stoppedAt: marker.stoppedAt,
  });
  return { cancelled: true, sessionId: id, leaseId, generation: cancelledGeneration };
}

export async function cancelWorker(
  state: ManagerState,
  owner: string,
  id: string,
  leaseId: string,
  generation?: string,
  sourceLeaseId?: string,
  resumeCommandId?: string,
): Promise<NativeWorkerCancelResult> {
  if (![id, leaseId].every((value) => UUID_PATTERN.test(value)))
    throw new Error('Native worker reservation and lease must be lowercase UUIDs');
  const root = join(state.root, 'cancelled-workers');
  privateDirectory(root);
  const markerPath = join(root, `${id}.json`);
  const marker = existsSync(markerPath) ? readJson<WorkerCancelMarker>(markerPath) : undefined;
  const found = state.sessions.get(id);
  const record = found && hydrateRecord(state, found);
  if (resumeCommandId !== undefined) {
    const fenced = fenceResumeCancellation(
      state,
      owner,
      id,
      leaseId,
      generation,
      resumeCommandId,
      record,
    );
    if (fenced) return fenced;
  }
  if (sourceLeaseId !== undefined)
    claimHandoffCancellationLease(state, owner, leaseId, generation, sourceLeaseId, record);
  const reconciledMarker = reconcileStoppedHandoffMarker(
    markerPath,
    marker,
    owner,
    id,
    leaseId,
    generation,
    sourceLeaseId,
    record,
  );
  if (reconciledMarker) return reconciledMarker;
  if (
    marker &&
    (marker.owner !== owner ||
      (marker.leaseId !== leaseId && record?.info.workerLeaseId !== leaseId))
  )
    throw new Error('Native worker cancellation belongs to another owner or task lease');
  // A replay of an earlier cancel cannot stop an explicitly resumed generation.
  if (
    marker?.leaseId === leaseId &&
    record &&
    record.info.generation !== (generation ?? marker.generation)
  )
    return {
      cancelled: true,
      sessionId: id,
      leaseId,
      generation: generation ?? marker.generation,
    };
  assertCancellationRecordOwnership(owner, leaseId, generation, marker, record);
  const cancelledGeneration = record?.info.generation ?? generation ?? marker?.generation;
  // This durable tombstone also catches ensure calls still awaiting executable probes.
  durableWrite(markerPath, {
    owner,
    leaseId,
    generation: cancelledGeneration,
    ...(marker?.stoppedAt ? { stoppedAt: marker.stoppedAt } : {}),
  });
  if (record) {
    await closeSession(state, owner, id);
    durableWrite(markerPath, {
      owner,
      leaseId,
      generation: cancelledGeneration,
      stoppedAt: new Date().toISOString(),
    });
  }
  return {
    cancelled: true,
    sessionId: id,
    leaseId,
    generation: cancelledGeneration,
    ...(record ? { session: snapshotSession(record) } : {}),
  };
}

function isStrictSubpath(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * A stopped read-only review workspace may transfer its retained conversation to a
 * successor round in the same workspace checkout, updating only the sandboxed task/support
 * roots while proving every other reviewer launch input against the saved digest.
 */
function canTransferWorkspacePolicy(
  record: SessionRecord,
  launch: NativeWorkerLaunch,
  previousFilesystemPolicy: NativeWorkerFilesystemPolicy | undefined,
  stopped: boolean,
): boolean {
  if (
    !stopped ||
    !record.context.workerLaunchDigest ||
    !previousFilesystemPolicy ||
    !launch.filesystemPolicy ||
    !launch.reviewerEnvironmentKeys ||
    launch.safetyTier !== 'sandboxed'
  )
    return false;
  const workspaceDir = dirname(record.info.cwd);
  if (workspaceDir === dirname(workspaceDir)) return false;
  try {
    validateNativeWorkerFilesystemPolicy(previousFilesystemPolicy);
    validateNativeWorkerFilesystemPolicy(launch.filesystemPolicy);
  } catch {
    return false;
  }
  if (
    !previousFilesystemPolicy.readOnlyRoots.includes(record.info.cwd) ||
    !launch.filesystemPolicy.readOnlyRoots.includes(record.info.cwd)
  )
    return false;
  const writableRoots = [
    ...previousFilesystemPolicy.writableRoots,
    ...launch.filesystemPolicy.writableRoots,
  ];
  if (!writableRoots.every((root) => isStrictSubpath(workspaceDir, root))) return false;
  return nativeWorkerLaunchMatchesDigest(record.context.workerLaunchDigest, {
    ...launch,
    filesystemPolicy: previousFilesystemPolicy,
  });
}

export function transferWorker(
  state: ManagerState,
  owner: string,
  id: string,
  generation: string,
  leaseId: string,
  launch: NativeWorkerLaunch,
  previousFilesystemPolicy?: NativeWorkerFilesystemPolicy,
): NativeSessionInfo {
  assertAdmissionOpen(state);
  const record = ownedRecord(state, owner, id);
  if (record.workerLeaseError) throw record.workerLeaseError;
  const stopped =
    ['closed', 'failed'].includes(record.info.state) &&
    Boolean(record.info.processStopped) &&
    Boolean(record.info.nativeSessionId);
  if (stopped) assertWorkerNotContinued(state, id);
  const exactMatch =
    Boolean(record.context.workerLaunchDigest) &&
    nativeWorkerLaunchMatchesDigest(record.context.workerLaunchDigest!, launch);
  if (
    record.info.generation !== generation ||
    (!exactMatch && !canTransferWorkspacePolicy(record, launch, previousFilesystemPolicy, stopped))
  )
    throw new Error('Native worker handoff must preserve generation and launch configuration');
  if (
    !stopped &&
    record.info.workerModelQuestions !== effectiveModelQuestions(launch.modelQuestions)
  )
    throw new Error('Native worker question tool changed; stop and resume with a fresh launch');
  if (record.info.workerLeaseId === launch.leaseId) {
    upgradeWorkerLaunchDigest(state, record, launch);
    return snapshotSession(record);
  }
  assertWorkerLease(state, owner, id, generation, leaseId);
  if (
    (record.info.state !== 'idle' && !stopped) ||
    record.sending ||
    record.compacting ||
    record.pendingRequests.size ||
    [...record.commands.values()].some((command) => command.queued)
  )
    throw new Error(
      'Native worker handoff requires an idle session or a confirmed stopped session with no pending requests',
    );
  record.workerHistory.assertNewLease(launch.leaseId);
  record.info.workerLeaseId = launch.leaseId;
  record.context.workerLaunchDigest = nativeWorkerLaunchDigest(launch);
  try {
    persistRecord(state, record);
  } catch (error) {
    // The write may have landed. Neither lease may submit more worker input until recovery.
    record.workerLeaseError = error as Error;
    throw error;
  }
  return snapshotSession(record);
}
