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
