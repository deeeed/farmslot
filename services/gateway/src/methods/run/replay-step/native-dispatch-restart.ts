import {
  Methods,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  type NativeWorkerSessionBinding,
  primaryRoleForFlow,
  type Run,
  type WorkerSignal,
} from '@farmslot/protocol';

import { selectAgentContext } from '../../../agents/contexts.js';
import { routeNativeExecution } from '../../../runners/native/node.js';

export interface NativeDispatchRestartInput {
  existing: Run;
  dispatchIdx: number;
  targetIdx: number;
  adoptedTaskSignal: WorkerSignal | null;
}

export type NativeSessionHostProbe = (
  binding: NativeWorkerSessionBinding,
) => Promise<NativeSessionInfo | null>;

function primaryNativeDispatchBinding(
  input: NativeDispatchRestartInput,
): NativeWorkerSessionBinding | null {
  const { existing, dispatchIdx, targetIdx, adoptedTaskSignal } = input;
  if (
    existing.transport !== 'native' ||
    dispatchIdx < 0 ||
    targetIdx !== dispatchIdx ||
    adoptedTaskSignal
  ) {
    return null;
  }
  const primary = selectAgentContext(existing, { role: primaryRoleForFlow(existing.flowType) });
  const binding = primary?.nativeSession;
  if (!binding || binding.recovery) return null;
  return binding;
}

/**
 * Synchronous check: whether replaying `dispatch` on a native run (without
 * explicit `freshDispatch: true`) already has authoritative host-confirmed stop
 * or lease release (`closedAt || releasedAt`) recorded in the gateway store.
 */
export function shouldRestartNativeWorkerOnDispatchReplay(
  input: NativeDispatchRestartInput,
): boolean {
  const binding = primaryNativeDispatchBinding(input);
  return Boolean(binding && (binding.closedAt || binding.releasedAt));
}

function hostSessionConfirmsStop(
  binding: NativeWorkerSessionBinding,
  session: NativeSessionInfo | null,
): boolean {
  if (!session) return false;
  if (session.id !== binding.sessionId) return false;
  if (session.workerLeaseId !== binding.leaseId) return false;
  if (binding.generation && session.generation !== binding.generation) return false;
  return (
    (session.state === 'closed' || session.state === 'failed') && session.processStopped === true
  );
}

async function defaultProbeNativeSession(
  binding: NativeWorkerSessionBinding,
): Promise<NativeSessionInfo | null> {
  const result = (await routeNativeExecution(
    binding.ownerPrincipalId,
    Methods.NATIVE_SESSION_READ,
    {
      sessionId: binding.sessionId,
      executionNodeId: binding.executionNodeId,
      limit: 1,
    },
  )) as NativeSessionReadResult;
  return result.session ?? null;
}

/**
 * Authoritative replay-planning check: restarts in one replay when the gateway
 * binding already records `closedAt || releasedAt`, OR when an accepted binding
 * without `closedAt` is confirmed stopped (`closed`/`failed` + `processStopped`)
 * by the native host for the exact matching `sessionId`, `leaseId`, and `generation`.
 *
 * Fails closed (`false`, preserving the existing binding) whenever the worker is
 * live, unknown, mismatched, or the host cannot be reached.
 */
export async function resolveNativeDispatchRestart(
  input: NativeDispatchRestartInput & { probeSession?: NativeSessionHostProbe },
): Promise<boolean> {
  const binding = primaryNativeDispatchBinding(input);
  if (!binding) return false;
  if (binding.closedAt || binding.releasedAt) return true;
  if (!binding.acceptedAt) return false;
  const probe = input.probeSession ?? defaultProbeNativeSession;
  try {
    return hostSessionConfirmsStop(binding, await probe(binding));
  } catch {
    // Host read unavailable or refused: fail closed and preserve the existing binding
    // so an ordinary dispatch replay never tears down a potentially live worker.
    return false;
  }
}

export function isNativeFreshRestartForReplay(
  existing: Run,
  params: { freshDispatch?: boolean },
  nativeDispatchRestart: boolean,
  hasWorkerRunnerOverride: boolean,
  targetIdx: number,
  dispatchIdx: number,
  prepareIdx: number,
): boolean {
  return (
    existing.transport === 'native' &&
    targetIdx >= 0 &&
    (params.freshDispatch === true ||
      nativeDispatchRestart ||
      hasWorkerRunnerOverride ||
      targetIdx < dispatchIdx ||
      (prepareIdx >= 0 && targetIdx <= prepareIdx))
  );
}

export function assertNoPendingNativeRecoveryForRestart(existing: Run): void {
  if (
    existing.agentContexts?.some(
      (context) =>
        context.nativeSession?.recovery &&
        !(context.role === 'review' && Boolean(context.nativeSession.stopUnconfirmedAt)),
    )
  ) {
    throw new Error('Reconcile the pending native recovery before restarting its task');
  }
}
