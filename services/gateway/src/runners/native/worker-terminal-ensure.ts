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
 * Surfaces structured auth failures when present, stamps `closedAt` when the host confirms
 * the process stopped so subsequent dispatch replays can restart cleanly instead of looping
 * in `reconciling`, and always terminates the launch attempt.
 */
export async function handleTerminalEnsureSession(
  params: HandleTerminalEnsureParams,
): Promise<never> {
  const { info, binding, context, runner, save } = params;
  if (info.processStopped || !info.processPid) {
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
    await save(
      { ...binding, closedAt },
      {
        status: info.state === 'failed' ? 'failed' : 'idle',
        completedAt: context.completedAt ?? closedAt,
      },
    );
  }
  throw new NativeWorkerOperationUncertainError(
    'launch',
    'Native worker reservation is terminal. Explicit recovery is required.',
    undefined,
  );
}
