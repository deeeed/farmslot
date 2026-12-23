import type {
  NativeSessionTargetParams,
  NativeWorkerControlTarget,
} from '../rpc/native-session.js';

// The query registry reads these while it loads, so this module must not import it, even indirectly.

/** Reject cursor/limit variants at registration. They belong only to readNativeHistory. */
export function nativeHistoryParams(value: unknown): NativeSessionTargetParams {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Native history requires a target.');
  const target = value as Record<string, unknown>;
  if (Object.keys(target).some((key) => !['sessionId', 'executionNodeId', 'worker'].includes(key)))
    throw new Error('Native history observations cannot contain cursors or page limits.');
  if (typeof target.sessionId !== 'string' || !target.sessionId)
    throw new Error('Native history requires sessionId.');
  const node = target.executionNodeId;
  if (node !== undefined && (typeof node !== 'string' || !node))
    throw new Error('Native history requires an execution node string.');
  let worker: NativeWorkerControlTarget | undefined;
  if (target.worker !== undefined) {
    if (!target.worker || typeof target.worker !== 'object' || Array.isArray(target.worker))
      throw new Error('Invalid native worker history binding.');
    const pin = target.worker as Record<string, unknown>;
    const keys = ['runId', 'contextId', 'generation', 'leaseId'];
    if (Object.keys(pin).some((key) => !keys.includes(key)))
      throw new Error('Unexpected native worker history binding field.');
    const part = (key: string): string => {
      const field = pin[key];
      if (typeof field !== 'string' || !field)
        throw new Error('Native worker history requires the complete pinned binding.');
      return field;
    };
    worker = {
      runId: part('runId'),
      contextId: part('contextId'),
      generation: part('generation'),
      leaseId: part('leaseId'),
    };
  }
  return {
    sessionId: target.sessionId,
    executionNodeId: node ?? 'local',
    ...(worker ? { worker } : {}),
  };
}

/**
 * How long a client waits for a conversation to open or a page of it. Longer than the 30 s the
 * gateway gives the session's node and host, so their own error arrives instead of a timeout.
 */
export const NATIVE_CONVERSATION_TIMEOUT_MS = 45_000;

/** How the registry reads one history. */
export const nativeHistoryReadPolicy = {
  requiresObservedRead: true,
  normalizeParams: nativeHistoryParams,
  timeoutMs: NATIVE_CONVERSATION_TIMEOUT_MS,
} as const;
