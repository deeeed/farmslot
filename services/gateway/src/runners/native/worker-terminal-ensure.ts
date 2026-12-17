import type {
  AgentContext,
  AgentContextStatus,
  NativeSessionInfo,
  NativeWorkerSessionBinding,
} from '@farmslot/protocol';

import { classifyRunnerAuthRequiredError } from './auth-preflight.js';
import { NativeWorkerOperationUncertainError } from './worker-error.js';

export interface HandleTerminalEnsureParams {
  info: NativeSessionInfo;
  binding: NativeWorkerSessionBinding;
  context: Pick<AgentContext, 'completedAt'>;
  runner: string;
  save: (
    nextBinding: NativeWorkerSessionBinding,
    extra?: { status?: AgentContextStatus; completedAt?: string },
  ) => Promise<unknown>;
}

/**
 * Handles an ENSURE snapshot whose native session is already terminal (`closed` or `failed`).
 * Surfaces structured auth failures when present, stamps `closedAt` strictly when the host
 * confirms `processStopped` (matching `worker-recovery.ts`) so subsequent dispatch replays can
 * restart cleanly instead of looping in `reconciling`, and always preserves the
 * `NativeWorkerOperationUncertainError` marker even if persisting `closedAt` fails.
 */
export async function handleTerminalEnsureSession(
  params: HandleTerminalEnsureParams,
): Promise<never> {
  const { info, binding, context, runner, save } = params;
  if (info.processStopped) {
    const authError = classifyRunnerAuthRequiredError({
      errorCode: info.errorCode,
      errorUserAction: info.errorUserAction,
      runner,
      node: binding.executionNodeId,
      profileId: binding.profile?.profileId,
      accountLabel: binding.accountLabel,
      detail: info.error,
    });
    if (authError) throw authError;
    const closedAt = new Date().toISOString();
    try {
      await save(
        { ...binding, closedAt },
        {
          // A failed session closed afterwards keeps its error: it still ended in failure.
          status: info.state === 'failed' || info.error ? 'failed' : 'idle',
          completedAt: context.completedAt ?? closedAt,
        },
      );
    } catch (saveError) {
      throw new NativeWorkerOperationUncertainError(
        'launch',
        'Native worker reservation is terminal and failed to persist stop state. Explicit recovery is required.',
        saveError,
      );
    }
  }
  throw new NativeWorkerOperationUncertainError(
    'launch',
    'Native worker reservation is terminal. Explicit recovery is required.',
    undefined,
  );
}
