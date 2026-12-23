import type {
  NativeSessionReadResult,
  NativeSessionTargetParams,
  NativeWorkerControlTarget,
} from '../rpc/native-session.js';
import { Methods } from '../rpc/registry.js';

import { type ResourceQuery, resourceQuery, type ResourceReadMethod } from './registry.js';

// What every page needs to key, store and invalidate a native history read. The transcript code
// that renders one is in native-history.ts, which Command Center loads with the chat views.

/** Dependencies are scoped to the authenticated reader's authorized native view.
 * The gateway stamps and invalidates these aliases only after handler-level authorization.
 * Cross-node inventories use an explicit owner collection, never a wildcard node.
 */
export function nativeObservationDependencies(method: string, params: unknown, ownerId: string) {
  const target = (params ?? {}) as {
    executionNodeId?: string;
    sessionId?: string;
    worker?: { runId: string };
  };
  if (!ownerId) throw new Error('Native observations require the saved authenticated owner.');
  const profiles =
    method === Methods.NATIVE_PROFILE_LIST || method === Methods.NATIVE_PROFILE_STATUS;
  if (!target.executionNodeId && method !== Methods.NATIVE_SESSION_READ)
    return [
      {
        family: profiles ? ('profiles' as const) : ('native-session' as const),
        scope: 'owner' as const,
        ownerId,
      },
    ];
  const nodeId = target.executionNodeId ?? 'local';
  if (profiles) return [{ family: 'profiles' as const, nodeId, ownerId }];
  return [
    {
      family: 'native-session' as const,
      nodeId,
      ownerId,
      ...(target.sessionId ? { sessionId: target.sessionId } : {}),
      ...(target.worker ? { workerId: target.worker.runId } : {}),
    },
  ];
}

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

/** How the registry reads one history: its parameters and its deadline. */
export const nativeHistoryReadPolicy = {
  normalizeParams: nativeHistoryParams,
  timeoutMs: NATIVE_CONVERSATION_TIMEOUT_MS,
};

/** Durable retention counts sessions, while in-memory observation identity keeps the lease pin. */
export function nativeHistoryStorageId(
  query: Pick<ResourceQuery, 'id' | 'method' | 'params'>,
): string {
  if (query.method !== Methods.NATIVE_SESSION_READ) return query.id;
  const target = nativeHistoryParams(query.params);
  return `${Methods.NATIVE_SESSION_READ}:${JSON.stringify({ executionNodeId: target.executionNodeId, sessionId: target.sessionId })}`;
}

export function storedNativeHistoryMatches(
  target: NativeSessionTargetParams,
  value: unknown,
): value is NativeSessionReadResult {
  if (!value || typeof value !== 'object') return false;
  const page = value as NativeSessionReadResult;
  return (
    page.session?.id === target.sessionId &&
    page.session.executionNodeId === (target.executionNodeId ?? 'local') &&
    Boolean(page.session.workerManaged) === Boolean(target.worker) &&
    Array.isArray(page.events) &&
    Number.isSafeInteger(page.cursor) &&
    (!target.worker ||
      (page.scope?.leaseId === target.worker.leaseId &&
        page.session.workerLeaseId === target.worker.leaseId &&
        page.session.generation === target.worker.generation))
  );
}

export function nativeObservationQuery<T>(
  method: string,
  params: unknown,
  ownerId: string,
): ResourceQuery<T> {
  return resourceQuery<T>(method as ResourceReadMethod, params, ownerId);
}
