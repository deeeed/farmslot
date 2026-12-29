import type { NativeConversationCursor, NativeWorkerControlTarget } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { readNativeWorkerTarget } from '../runners/native/worker-history.js';

export function readCursor(value: unknown): NativeConversationCursor | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new GatewayMethodError('INVALID_PARAMS', 'Invalid native conversation cursor');
  const cursor = value as Record<string, unknown>;
  for (const key of ['hostGeneration', 'generation', 'sessionId', 'executionNodeId'])
    if (typeof cursor[key] !== 'string' || !cursor[key])
      throw new GatewayMethodError('INVALID_PARAMS', 'Invalid native conversation cursor');
  if (
    typeof cursor.sequence !== 'number' ||
    !Number.isSafeInteger(cursor.sequence) ||
    cursor.sequence < 0
  )
    throw new GatewayMethodError('INVALID_PARAMS', 'Invalid native conversation cursor');
  return {
    hostGeneration: String(cursor.hostGeneration),
    generation: String(cursor.generation),
    sessionId: String(cursor.sessionId),
    executionNodeId: String(cursor.executionNodeId),
    sequence: cursor.sequence,
    ...(cursor.worker !== undefined ? { worker: readNativeWorkerTarget(cursor.worker) } : {}),
  };
}

export function sameWorker(a?: NativeWorkerControlTarget, b?: NativeWorkerControlTarget): boolean {
  return (
    a?.runId === b?.runId &&
    a?.contextId === b?.contextId &&
    a?.leaseId === b?.leaseId &&
    a?.generation === b?.generation
  );
}

/** The checked parameters of `native.session.subscribe`. */
export function readSubscribeParams(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new GatewayMethodError('INVALID_PARAMS', 'Native conversation target required');
  const params = value as Record<string, unknown>;
  const { sessionId, executionNodeId } = params;
  if (
    typeof sessionId !== 'string' ||
    !sessionId.trim() ||
    (executionNodeId !== undefined &&
      (typeof executionNodeId !== 'string' || !executionNodeId.trim()))
  )
    throw new GatewayMethodError('INVALID_PARAMS', 'Invalid native conversation target');
  const allowed = ['sessionId', 'executionNodeId', 'worker', 'after', 'leanDeltas'];
  if (Object.keys(params).some((key) => !allowed.includes(key)))
    throw new GatewayMethodError('INVALID_PARAMS', 'Unexpected native conversation parameters');
  if (params.leanDeltas !== undefined && params.leanDeltas !== true)
    throw new GatewayMethodError('INVALID_PARAMS', 'leanDeltas must be true when present');
  return {
    sessionId,
    nodeId: typeof executionNodeId === 'string' ? executionNodeId : 'local',
    after: readCursor(params.after),
    worker: params.worker === undefined ? undefined : readNativeWorkerTarget(params.worker),
    lean: params.leanDeltas === true,
  };
}
