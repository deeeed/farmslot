import type { NativeSessionReadResult, NativeSessionTargetParams } from '../rpc/native-session.js';
import { Methods } from '../rpc/registry.js';

import { nativeHistoryParams } from './native-history-params.js';
import { type ResourceQuery, resourceQuery, type ResourceReadMethod } from './registry.js';

export * from './native-history-params.js';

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
