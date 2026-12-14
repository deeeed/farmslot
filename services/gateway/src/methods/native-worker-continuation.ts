import {
  isTerminalRunStatus,
  Methods,
  type NativeSessionInfo,
  type Principal,
  type Run,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { blindTrialWorkerBoundary } from '../evals/blind-git.js';
import { routeNativeExecution } from '../runners/native/node.js';
import { getRun } from '../runs/store.js';
import { isStandaloneAdmin, standaloneOwner } from '../security/native-standalone.js';
import { assertNativeRunOwner } from '../security/native-worker-owner.js';

import { selectSessionContext } from './run/session-command.js';

export function closedWorkerSource(run: Run, params: Record<string, unknown>) {
  const { context, role } = selectSessionContext(run, {
    contextId: typeof params.contextId === 'string' ? params.contextId : undefined,
  });
  const binding = context?.nativeSession;
  if (
    !context ||
    run.transport !== 'native' ||
    !isTerminalRunStatus(run.status) ||
    !binding?.closedAt ||
    binding.releasedAt ||
    binding.recovery ||
    binding.stopUnconfirmedAt ||
    !binding.generation ||
    !binding.executionNodeId ||
    !binding.leaseId ||
    !binding.sessionId ||
    context.runId !== run.id ||
    context.nativeSessionOwner ||
    !context.runnerSessionId?.trim() ||
    !context.runner ||
    binding.ownerPrincipalId !== run.nativeOwnerPrincipalId ||
    (params.generation !== undefined && params.generation !== binding.generation) ||
    (params.leaseId !== undefined && params.leaseId !== binding.leaseId)
  )
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      'Select a closed native worker on a completed run',
    );
  if (blindTrialWorkerBoundary(run, role))
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'A blind trial conversation must stay inside its trial',
    );
  return {
    workerOwner: binding.ownerPrincipalId,
    executionNodeId: binding.executionNodeId,
    sessionId: binding.sessionId,
    generation: binding.generation,
    leaseId: binding.leaseId,
    runner: context.runner,
    runnerSessionId: context.runnerSessionId,
    stateDirectory: binding.stateDirectory,
  };
}

function hasRequester(session: NativeSessionInfo) {
  const { requestedByPrincipalId: id, requestedByPrincipalGeneration: generation } = session;
  return (
    typeof id === 'string' &&
    id.trim().length > 0 &&
    typeof generation === 'number' &&
    Number.isSafeInteger(generation) &&
    generation >= 0
  );
}

export async function continueNativeWorker(
  value: unknown,
  principal: Principal,
  allowWorkers: boolean,
) {
  if (!allowWorkers || !isStandaloneAdmin(principal))
    throw new GatewayMethodError('AUTH_FORBIDDEN', 'Worker continuation requires an administrator');
  if (
    !value ||
    typeof value !== 'object' ||
    !('runId' in value) ||
    typeof value.runId !== 'string' ||
    Object.entries(value).some(
      ([key, v]) =>
        !['runId', 'contextId', 'generation', 'leaseId'].includes(key) ||
        typeof v !== 'string' ||
        !v.trim(),
    )
  )
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      'Expected a run ID and optional worker selection',
    );
  const run = getRun(value.runId);
  if (!run) throw new GatewayMethodError('NOT_FOUND', 'Worker run not found');
  assertNativeRunOwner(run);
  const source = closedWorkerSource(run, value);
  const owner = standaloneOwner(principal, source.executionNodeId);
  const requester = { principalId: principal.id, principalGeneration: principal.generation ?? 0 };
  const { session, reused } = (await routeNativeExecution(
    owner,
    Methods.NATIVE_SESSION_CONTINUE_WORKER,
    source,
    requester,
  )) as { session: NativeSessionInfo; reused?: boolean };
  if (
    standaloneOwner(principal, source.executionNodeId) !== owner ||
    session.ownerPrincipalId !== owner ||
    session.executionNodeId !== source.executionNodeId ||
    session.workerManaged ||
    session.workerLeaseId ||
    session.approvalMode !== 'ask' ||
    !session.id ||
    session.id === source.sessionId ||
    session.runner !== source.runner ||
    session.nativeSessionId !== source.runnerSessionId ||
    // A reopened journal retains the original requester, even under another admin.
    (reused === true
      ? !hasRequester(session)
      : session.requestedByPrincipalId !== principal.id ||
        session.requestedByPrincipalGeneration !== requester.principalGeneration)
  )
    throw new GatewayMethodError(
      'NATIVE_SESSION_ERROR',
      'Worker continuation returned a mismatched chat',
    );
  return { session };
}
