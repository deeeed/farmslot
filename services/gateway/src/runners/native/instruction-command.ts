// One worker instruction on the wire: its send, and whether the host holds it after a failed one.
import { NATIVE_WORKER_SEND } from '@farmslot/agent-runtime/native';
import {
  isNativeHostUnavailableError,
  isNativeHostVersionSkewError,
} from '@farmslot/agent-runtime/native/host-unavailable';
import { NATIVE_SESSION_COMMAND_STATUS } from '@farmslot/agent-runtime/native/service';
import type {
  NativeCommandObservation,
  NativeSessionSendResult,
  NativeWorkerSessionBinding,
} from '@farmslot/protocol';

import { NodeTransportUnavailableError } from '../../fleet/node-transport-errors.js';

import { routeNativeExecution } from './node.js';

export async function sendInstructionCommand(
  binding: NativeWorkerSessionBinding,
  commandId: string,
  text: string,
): Promise<'confirmed' | 'attempted' | 'queued'> {
  const result = (await routeNativeExecution(binding.ownerPrincipalId, NATIVE_WORKER_SEND, {
    sessionId: binding.sessionId,
    executionNodeId: binding.executionNodeId,
    generation: binding.generation,
    leaseId: binding.leaseId,
    commandId,
    text,
  })) as NativeSessionSendResult;
  if (result.commandId !== commandId)
    throw new Error('Native instruction returned another command receipt');
  return result.queued ? 'queued' : result.accepted ? 'confirmed' : 'attempted';
}

/** The send stopped before the host received the command. */
function refusedBeforeHost(error: unknown): boolean {
  return (
    (error instanceof NodeTransportUnavailableError && error.admitted === false) ||
    isNativeHostUnavailableError(error) ||
    isNativeHostVersionSkewError(error)
  );
}

/**
 * Whether the host may hold a command whose send threw `error`. The host's exact receipt decides;
 * when it cannot be asked, the answer is yes, because the worker may have the text.
 */
export async function hostMayHoldInstruction(
  binding: NativeWorkerSessionBinding,
  commandId: string,
  error: unknown,
): Promise<boolean> {
  if (refusedBeforeHost(error)) return false;
  try {
    const observed = (await routeNativeExecution(
      binding.ownerPrincipalId,
      NATIVE_SESSION_COMMAND_STATUS,
      { sessionId: binding.sessionId, executionNodeId: binding.executionNodeId, commandId },
    )) as NativeCommandObservation;
    return observed.receipt !== undefined;
  } catch (lookupError) {
    const reason = lookupError instanceof Error ? lookupError.message : String(lookupError);
    console.warn(
      `[native-worker] command ${commandId.slice(0, 8)} receipt lookup failed: ${reason}`,
    );
    return true;
  }
}
