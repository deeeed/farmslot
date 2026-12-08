import { NODE_EXEC_CLOSEOUT_MS, type NodeLinkOperationRequest } from '@farmslot/protocol';
import { TASK_RUNTIME_CLOSEOUT_MS } from '@farmslot/slot-config/task-runtime';

/** Cancel RPC timeout under transient CPU/disk load on the target node. */
export const NODE_LINK_CANCEL_RPC_TIMEOUT_MS = 15_000;

export function operationCloseoutMs(request: NodeLinkOperationRequest): number {
  return request.operation === 'process.run'
    ? (request.input.closeoutTimeoutMs ?? NODE_EXEC_CLOSEOUT_MS)
    : request.operation === 'task.runtime'
      ? TASK_RUNTIME_CLOSEOUT_MS
      : 0;
}

/** Process/task operations get extra closeout transport grace under transient CPU load. */
export function operationTransportGraceMs(request: NodeLinkOperationRequest): number {
  return request.operation === 'process.run' || request.operation === 'task.runtime'
    ? 15_000
    : 5_000;
}

export function closeoutWaitMs(request: NodeLinkOperationRequest): number {
  return operationCloseoutMs(request) + operationTransportGraceMs(request);
}

export function commandRpcTimeoutMs(
  invocationTimeoutMs: number | undefined,
  request: NodeLinkOperationRequest,
): number {
  return (invocationTimeoutMs ?? 60_000) + closeoutWaitMs(request);
}
