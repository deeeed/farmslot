// Worker transport admission for dispatch queue rows.
import {
  parseNativeProfileReference,
  type QueueItem,
  type WorkerTransport,
} from '@farmslot/protocol';

import type { InternalDispatchQueueAddParams } from '../core/queue-types.js';
import {
  assertNativeRunner,
  assertRunnerTransport,
  normalizeRunner,
  runnerRequiresNativeTransport,
} from '../runners/registry.js';
import { getRun } from '../runs/store.js';
import {
  isTerminalOnlyRunner,
  ownsNativeWorker,
  resolveWorkerTransport,
  type WorkerTransportDefault,
} from '../runs/worker-transport.js';
import {
  requireNativeProfileOwner,
  resolveReviewWorkspaceOwner,
} from '../security/native-worker-owner.js';
import { isWorkOriginator, type WorkOriginator } from '../security/work-originator.js';

export interface QueueTransportOptions {
  /** Set only by a live admin dispatch.queue.add that delegated static review. */
  delegatedOwnerPrincipalId?: string;
  /** From `queueTransportDefault`; omitted leaves an open transport to run creation. */
  transportDefault?: WorkerTransportDefault;
}

/** Queue record fields that only the gateway reads. */
export interface QueueTransportRecord {
  transport?: WorkerTransport;
  /** `transport` came from the operator default, so a new author who cannot own it gets tmux. */
  transportDefaulted?: true;
}

const principalIdOf = (originator: WorkOriginator): string | undefined =>
  originator.kind === 'principal' ? originator.principalId : undefined;

/** Refuses a row whose worker could never launch, and decides the transport it is queued with. */
export function admitQueueTransport(
  params: InternalDispatchQueueAddParams,
  originator: WorkOriginator,
  { delegatedOwnerPrincipalId, transportDefault }: QueueTransportOptions,
): QueueTransportRecord & Pick<QueueItem, 'nativeProfile'> {
  const requested = params.transport;
  if (requested !== undefined && requested !== 'tmux' && requested !== 'native')
    throw new Error('Unknown queued worker transport');
  const runner = params.runner ? normalizeRunner(params.runner) : undefined;
  if (runner && requested) assertRunnerTransport(runner, requested);
  const principalId = principalIdOf(originator);
  const requireOwner = () =>
    params.reviewWorkspaceTarget
      ? resolveReviewWorkspaceOwner(delegatedOwnerPrincipalId ?? principalId)
      : requireNativeProfileOwner(principalId);
  const transport = resolveWorkerTransport({
    requested,
    inherited: params.parentRunId ? getRun(params.parentRunId)?.transport : undefined,
    runner,
    hasParent: Boolean(params.parentRunId),
    transportDefault,
    queueKind: params.queueKind,
    requireOwner,
  });
  if (params.nativeProfile !== undefined && transport !== 'native')
    throw new Error('Native profile selection requires native worker transport');
  const nativeProfile =
    params.nativeProfile === undefined
      ? undefined
      : parseNativeProfileReference(params.nativeProfile);
  if (nativeProfile && runner && runner !== nativeProfile.runner)
    throw new Error('Selected native profile belongs to another worker runner');
  if (transport === 'native') {
    if (runner) assertNativeRunner(runner);
    requireOwner();
    if (params.queueKind && params.queueKind !== 'dispatch')
      throw new Error('Native worker transport is only supported for dispatch queue items');
  }
  const defaulted =
    transportDefault && transport && !nativeProfile && !runnerRequiresNativeTransport(runner);
  return {
    ...(transport ? { transport } : {}),
    ...(defaulted ? { transportDefaulted: true as const } : {}),
    ...(nativeProfile ? { nativeProfile } : {}),
  };
}

/**
 * A defaulted native row moves to tmux when its worker could not launch natively: its author lost
 * ownership (an operator edit re-authored it, or the policy changed while it waited), or it names
 * no runner and the selected slot records one without native support. An explicit native row stays
 * native and is refused at dispatch. Returns whether the row moved.
 */
export function settleDefaultedTransport(
  record: QueueTransportRecord & Pick<QueueItem, 'runner'> & { originator?: unknown },
  slotRunner?: string | null,
): boolean {
  if (!record.transportDefaulted || record.transport !== 'native') return false;
  const principalId = isWorkOriginator(record.originator)
    ? principalIdOf(record.originator)
    : undefined;
  if (
    (record.runner || !isTerminalOnlyRunner(slotRunner)) &&
    ownsNativeWorker(() => requireNativeProfileOwner(principalId))
  )
    return false;
  record.transport = 'tmux';
  return true;
}
