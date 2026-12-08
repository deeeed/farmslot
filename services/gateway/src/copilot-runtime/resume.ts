import {
  buildDrainRehydrateLaunch,
  type NativeSessionClient,
} from '@farmslot/agent-runtime/native';
import type {
  CopilotCheckoutIdentity,
  CopilotWorkloadSnapshot,
  NativeCommandReceipt,
  NativeSessionEvent,
  NativeSessionInfo,
} from '@farmslot/protocol';

import { resolveTrustedNativeExecutable } from '../runners/native/node.js';

import type { PersistedCopilotRuntime } from './session-store.js';

export type CopilotNativeResumePlan =
  | { kind: 'already-live'; session: NativeSessionInfo }
  | { kind: 'resume'; launch: ReturnType<typeof buildDrainRehydrateLaunch> };

export function assertCopilotNative(info: NativeSessionInfo, owner: string, id: string): void {
  if (
    info.workerManaged ||
    info.ownerPrincipalId !== owner ||
    info.id !== id ||
    info.executionNodeId !== 'local'
  ) {
    throw new Error('Co-Pilot native source identity changed');
  }
}

/**
 * Validate and plan resuming Co-Pilot's existing native session while preserving its UUID and
 * conversation history.
 */
export function prepareCopilotNativeResume(
  existing: NativeSessionInfo,
  expectedOwner: string,
  expectedId: string,
): CopilotNativeResumePlan {
  assertCopilotNative(existing, expectedOwner, expectedId);
  if (!['closed', 'failed'].includes(existing.state)) {
    return { kind: 'already-live', session: existing };
  }
  if (existing.processPid && !existing.processStopped) {
    throw new Error('Wait for the previous native process to stop before resuming Co-Pilot');
  }
  if (
    !existing.capabilities.resume ||
    !existing.nativeSessionId ||
    existing.capabilities.resumeUnavailableReason
  ) {
    throw new Error(
      existing.capabilities.resumeUnavailableReason ??
        'This Co-Pilot session cannot be resumed; start a fresh Co-Pilot session instead',
    );
  }
  return { kind: 'resume', launch: buildDrainRehydrateLaunch(existing) };
}

/** Resume a closed/failed Co-Pilot native session in place via `native.create({ resumeSessionId })`. */
export async function executeCopilotNativeResume(input: {
  native: Pick<NativeSessionClient, 'inspect'> & { create?: NativeSessionClient['create'] };
  owner: string;
  sessionId: string;
  authorize: () => void;
  isAborted: () => boolean;
}): Promise<NativeSessionInfo> {
  const existing = await input.native.inspect(input.owner, input.sessionId);
  const plan = prepareCopilotNativeResume(existing, input.owner, input.sessionId);
  input.authorize();
  if (plan.kind === 'already-live') return plan.session;
  if (!input.native.create) {
    throw new Error('Co-Pilot native transport does not support resuming sessions');
  }
  const trustedExecutable = await resolveTrustedNativeExecutable(existing.runner, 'local');
  if (input.isAborted()) throw new Error('Co-Pilot start was stopped');
  input.authorize();
  const resumed = await input.native.create(
    input.owner,
    plan.launch.params,
    plan.launch.requester,
    trustedExecutable ?? plan.launch.executable,
  );
  if (
    resumed.workerManaged ||
    resumed.ownerPrincipalId !== input.owner ||
    resumed.id !== input.sessionId ||
    resumed.executionNodeId !== 'local'
  ) {
    throw new Error('Co-Pilot native source identity changed');
  }
  if (input.isAborted()) throw new Error('Co-Pilot start was stopped');
  return resumed;
}

/** True when an in-flight retired-session reconciliation has been superseded by resume/stop/rollover. */
export function isRetiredReconcileStale(
  disposed: boolean,
  stopping: boolean,
  rollingOver: boolean,
  persisted: PersistedCopilotRuntime | null,
  expectedSessionId: string,
): boolean {
  return (
    disposed ||
    stopping ||
    rollingOver ||
    persisted?.session.nativeSession?.sessionId !== expectedSessionId ||
    persisted?.stoppedNativeSessionId !== expectedSessionId
  );
}

/** Check whether a re-hydrated native session matches this Co-Pilot runtime and can be adopted. */
export function canAdoptRehydratedCopilotSession(
  persisted: PersistedCopilotRuntime | null,
  resumed: NativeSessionInfo,
  operatorStopped: boolean,
): persisted is PersistedCopilotRuntime {
  const target = persisted?.session.nativeSession;
  return Boolean(
    persisted &&
    target &&
    target.sessionId === resumed.id &&
    !operatorStopped &&
    !persisted.operatorStopped &&
    !resumed.workerManaged &&
    resumed.executionNodeId === 'local' &&
    resumed.ownerPrincipalId === persisted.nativeOwnerPrincipalId,
  );
}

/** Validate preconditions for an explicit operator resume of Co-Pilot's current native session. */
export function resolveCopilotResumeTarget(
  persisted: PersistedCopilotRuntime | null,
  owner: string,
  legacyCount: number,
  legacyReason: string,
): string {
  if (legacyCount) throw new Error(legacyReason);
  const session = persisted?.session;
  if (session?.status === 'stopping') throw new Error('Wait for the original Co-Pilot to stop');
  const target = session?.nativeSession;
  if (!target)
    throw new Error('No previous Co-Pilot session to resume; start a new session instead');
  const storedOwner = persisted?.nativeOwnerPrincipalId;
  if (storedOwner && storedOwner !== owner)
    throw new Error('Stop the original-owner Co-Pilot before changing its native owner');
  return target.sessionId;
}

/** Update persisted Co-Pilot state after its native session has been resumed or re-hydrated. */
export function applyResumedCopilotSession(
  persisted: PersistedCopilotRuntime,
  resumed: NativeSessionInfo,
  nowIso: string,
  workload: CopilotWorkloadSnapshot,
): void {
  delete persisted.operatorStopped;
  delete persisted.stoppedNativeSessionId;
  delete persisted.pendingNativeSessionId;
  delete persisted.pendingRollover;
  const session = persisted.session;
  session.status = 'running';
  delete session.terminalReason;
  session.reconnectedAt = nowIso;
  session.updatedAt = nowIso;
  session.workload = workload;
  session.lastDelivery = {
    id: `copilot-bootstrap:${resumed.id}`,
    state: 'accepted',
    requestedAt: session.startedAt ?? nowIso,
    settledAt: nowIso,
  };
}

export function isObservationChanged(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'RESOURCE_OBSERVATION_CHANGED';
}

export function isNotFoundError(error: unknown): boolean {
  return Boolean(
    error && typeof error === 'object' && 'code' in error && error.code === 'NOT_FOUND',
  );
}

export function isBusyNativeError(error: unknown): boolean {
  return Boolean(
    error && typeof error === 'object' && 'code' in error && error.code === 'NATIVE_SESSION_BUSY',
  );
}

export function isSourceUnavailableError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === 'NATIVE_SOURCE_UNAVAILABLE',
  );
}

export function isActiveNativeTurn(
  info: NativeSessionInfo,
  pendingRequests: readonly NativeSessionEvent[],
  commands: readonly NativeCommandReceipt[] = [],
): boolean {
  return (
    ['starting', 'running', 'waiting', 'closing'].includes(info.state) ||
    pendingRequests.length > 0 ||
    commands.some((command) => command.queued === true || command.state === 'pending')
  );
}

/** The parts of a checkout snapshot a status read reports and a dangerous launch binds. */
export function sameCheckout(a: CopilotCheckoutIdentity, b: CopilotCheckoutIdentity): boolean {
  return (
    a.path === b.path &&
    a.branch === b.branch &&
    a.head === b.head &&
    sameDirtyPaths(a.dirtyPaths, b.dirtyPaths)
  );
}

export function sameDirtyPaths(
  current: readonly string[],
  approved: readonly string[] | undefined,
): boolean {
  return (
    Array.isArray(approved) &&
    current.length === approved.length &&
    current.every((file, index) => file === approved[index])
  );
}
