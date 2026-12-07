import { primaryRoleForFlow, type Run, type WorkerSignal } from '@farmslot/protocol';

import { selectAgentContext } from '../../../agents/contexts.js';

export interface NativeDispatchRestartInput {
  existing: Run;
  dispatchIdx: number;
  targetIdx: number;
  adoptedTaskSignal: WorkerSignal | null;
}

/**
 * Determine whether replaying `dispatch` on a native run (without explicit
 * `freshDispatch: true`) must retire the previous native worker context and
 * start fresh instead of re-entering reconciliation on a finished/closed lease.
 *
 * Keeps reconciliation intact (`false`) when `dispatch` itself failed/uncertain
 * on an open binding (`!closedAt && !releasedAt`), or when a pending native
 * recovery still requires explicit reconciliation.
 */
export function shouldRestartNativeWorkerOnDispatchReplay(
  input: NativeDispatchRestartInput,
): boolean {
  const { existing, dispatchIdx, targetIdx, adoptedTaskSignal } = input;
  if (
    existing.transport !== 'native' ||
    dispatchIdx < 0 ||
    targetIdx !== dispatchIdx ||
    adoptedTaskSignal
  ) {
    return false;
  }
  const primary = selectAgentContext(existing, { role: primaryRoleForFlow(existing.flowType) });
  const binding = primary?.nativeSession;
  if (!binding || binding.recovery) return false;
  if (binding.closedAt || binding.releasedAt) return true;
  const dispatchStep = existing.steps[dispatchIdx];
  const dispatchSettled =
    dispatchStep?.status === 'done' && !dispatchStep.outputs?.nativeWorkerOperationUncertain;
  return dispatchSettled && Boolean(binding.acceptedAt);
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
