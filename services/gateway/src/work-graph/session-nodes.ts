import {
  Methods,
  type NativeSessionListResult,
  type WorkGraphAddNodeParams,
  type WorkGraphProjection,
  type WorkNode,
  type WorkSessionLifecycleState,
} from '@farmslot/protocol';

import { onNativeSessionChange } from '../resources/native-session-changes.js';
import { routeNativeExecution } from '../runners/native/node.js';
import { getRun } from '../runs/store.js';
import type { WorkOriginator } from '../security/work-originator.js';

import { assertMutableWorkGraph, type WorkGraphRecord } from './interactive-edges.js';
import {
  isSessionNode,
  normalizeSessionSpec,
  patchSessionNode,
  sessionNodeTags,
  syncSessionNode,
} from './node-kinds.js';
import { loadedWorkGraphRuntime, workGraphRuntime } from './runtime-registry.js';

interface Observation {
  state: WorkSessionLifecycleState;
  pending: boolean;
  owner?: string;
}

/**
 * Last observed lifecycle per `executionNodeId/sessionId`; unchanged observations stay O(1).
 * Bounded: the oldest entries are dropped past the cap (a dropped session simply re-seeds on
 * its next observation, and its node keeps the persisted `observedState`).
 */
const lastObserved = new Map<string, Observation>();
const LAST_OBSERVED_CAP = 2000;
const sessionKey = (executionNodeId: string, sessionId: string) =>
  `${executionNodeId}/${sessionId}`;

function applyObservation(node: WorkNode, now: string): void {
  const session = node.session;
  if (!session) return;
  const observed = lastObserved.get(sessionKey(session.executionNodeId, session.nativeSessionId));
  if (!observed) return;
  session.observedState = observed.state;
  if (observed.owner) session.ownerPrincipalId = observed.owner;
  if (observed.pending) session.pendingRequest = true;
  else delete session.pendingRequest;
  session.observedAt = now;
}

/**
 * `workGraph.addNode` with `kind: 'session'`. Session nodes never dispatch, so they may join a
 * live graph; re-adding the same `(executionNodeId, nativeSessionId)` updates the binding.
 */
export async function addWorkGraphSessionNode(
  snapshot: WorkGraphRecord,
  params: WorkGraphAddNodeParams,
  originator: WorkOriginator | undefined,
): Promise<{ graph: WorkGraphProjection }> {
  const runtime = workGraphRuntime();
  assertMutableWorkGraph(snapshot, 'workGraph.addNode');
  if (params.backlogItemId || params.reference)
    throw new Error('Session work nodes cannot set backlogItemId or reference');
  const session = normalizeSessionSpec(params.session);
  const now = new Date().toISOString();
  const existing = snapshot.nodes.find(
    (node) =>
      isSessionNode(node) &&
      node.session?.nativeSessionId === session.nativeSessionId &&
      node.session.executionNodeId === session.executionNodeId,
  );
  const tags = sessionNodeTags(params.tags);
  if (existing) {
    patchSessionNode(existing, {
      ...(params.session?.slotId !== undefined ? { slotId: session.slotId } : {}),
      ...(params.session?.runId !== undefined ? { runId: session.runId } : {}),
      ...(params.session?.role !== undefined ? { role: session.role } : {}),
      ...(params.session?.label !== undefined ? { label: session.label } : {}),
    });
    if (tags) existing.tags = tags;
    existing.updatedAt = now;
  } else {
    const id = runtime.normalizeId(
      'wn',
      params.id,
      `session-${session.label ?? ''}-${session.executionNodeId}-${session.nativeSessionId}`,
    );
    if (snapshot.nodes.some((node) => node.id === id))
      throw new Error(`Work node already exists: ${id}`);
    const node: WorkNode = {
      id,
      graphId: snapshot.graph.id,
      kind: 'session',
      session,
      ...(tags ? { tags } : {}),
      status: 'planned',
      waitingOn: [],
      updatedAt: now,
    };
    applyObservation(node, now);
    syncSessionNode(node, getRun, now);
    snapshot.nodes.push(node);
  }
  snapshot.graph.updatedAt = now;
  const result = await commit(snapshot, originator);
  // A session observed before it was bound (for example a worker created with a prompt) must
  // still get its host lifecycle subscription, or an unwatched exit never settles the node.
  syncSessionNodeSubscriptions();
  return result;
}

async function commit(
  snapshot: WorkGraphRecord,
  originator: WorkOriginator | undefined,
): Promise<{ graph: WorkGraphProjection }> {
  const runtime = workGraphRuntime();
  runtime.restampWorkGraph(snapshot, originator);
  await runtime.persistNow(snapshot);
  runtime.emit(snapshot);
  return { graph: runtime.project(snapshot) };
}

export interface ObservedSessionRow {
  id: string;
  executionNodeId?: string;
  state?: WorkSessionLifecycleState;
  pendingRequestSince?: string;
  /**
   * False when the read came from a single-session RPC that omits pending-request metadata
   * (e.g. `inspect`, `rename`, `commandStatus`), so an already-observed gate is not cleared
   * while the session remains in `waiting`.
   */
  pendingKnown?: boolean;
  ownerPrincipalId?: string;
}

/**
 * Derives `pendingRequestSince` and `pendingKnown` for a single-session RPC result so detail
 * reads with sibling `pendingRequests` preserve graph gates while `inspect`/`rename` reads
 * never clear an active `waiting` gate.
 */
export function pendingObservationFromNativeResult(
  result: object,
  session: Pick<ObservedSessionRow, 'pendingRequestSince'>,
): Pick<ObservedSessionRow, 'pendingRequestSince' | 'pendingKnown'> {
  const hasPendingArray =
    'pendingRequests' in result &&
    Array.isArray((result as { pendingRequests?: unknown }).pendingRequests);
  if (!hasPendingArray) {
    return {
      ...(session.pendingRequestSince ? { pendingRequestSince: session.pendingRequestSince } : {}),
      pendingKnown: Boolean(session.pendingRequestSince),
    };
  }
  let first: string | undefined;
  for (const item of (result as { pendingRequests: readonly unknown[] }).pendingRequests) {
    if (!item || typeof item !== 'object') continue;
    const event = item as { at?: unknown; request?: unknown; responseState?: unknown };
    if (!event.request || event.responseState) continue;
    const at = typeof event.at === 'string' && event.at ? event.at : undefined;
    if (at && (!first || at < first)) first = at;
  }
  if (!first) {
    const omitted = (result as { metadataOmitted?: unknown }).metadataOmitted;
    if (
      omitted &&
      typeof omitted === 'object' &&
      typeof (omitted as { pendingRequests?: unknown }).pendingRequests === 'number' &&
      (omitted as { pendingRequests: number }).pendingRequests > 0
    ) {
      first = new Date().toISOString();
    }
  }
  return {
    ...(first ? { pendingRequestSince: first } : { pendingRequestSince: undefined }),
    pendingKnown: true,
  };
}

/**
 * Called wherever the gateway observes a native session row (routed results and confirmed
 * lifecycle transitions). Session nodes bound to it re-project their status; nothing here
 * reads runner output.
 */
export function observeWorkGraphSessionState(row: ObservedSessionRow): void {
  if (!row.state) return;
  const key = sessionKey(row.executionNodeId ?? 'local', row.id);
  const previous = lastObserved.get(key);
  const pending =
    row.pendingKnown === false && !row.pendingRequestSince && row.state === 'waiting'
      ? Boolean(previous?.pending)
      : Boolean(row.pendingRequestSince);
  if (previous?.state === row.state && previous.pending === pending) return;
  lastObserved.delete(key);
  lastObserved.set(key, {
    state: row.state,
    pending,
    ...(row.ownerPrincipalId ? { owner: row.ownerPrincipalId } : {}),
  });
  if (lastObserved.size > LAST_OBSERVED_CAP) {
    const oldest = lastObserved.keys().next().value;
    if (oldest !== undefined) lastObserved.delete(oldest);
  }
  // Before the store loads (early boot) the cache above still seeds nodes added later.
  const runtime = loadedWorkGraphRuntime();
  if (!runtime) return;
  const affected = runtime
    .allGraphs()
    .filter(
      (snapshot) =>
        snapshot.graph.status !== 'archived' &&
        snapshot.nodes.some(
          (node) =>
            isSessionNode(node) &&
            node.session?.nativeSessionId === row.id &&
            node.session.executionNodeId === (row.executionNodeId ?? 'local'),
        ),
    );
  for (const snapshot of affected) void refreshSessionNodes(snapshot.graph.id, row.id);
}

function refreshSessionNodes(graphId: string, sessionId: string): Promise<void> {
  const runtime = workGraphRuntime();
  return runtime
    .withMutation(async () => {
      const snapshot = runtime.requireGraph(graphId);
      const now = new Date().toISOString();
      let changed = false;
      for (const node of snapshot.nodes) {
        if (!isSessionNode(node) || node.session?.nativeSessionId !== sessionId) continue;
        const before = `${node.status}|${node.session.observedState}|${node.session.pendingRequest}`;
        applyObservation(node, now);
        syncSessionNode(node, getRun, now);
        changed ||=
          before !== `${node.status}|${node.session.observedState}|${node.session.pendingRequest}`;
      }
      if (!changed) return;
      snapshot.graph.updatedAt = now;
      await runtime.persistNow(snapshot);
      runtime.emit(snapshot);
      syncSessionNodeSubscriptions();
    })
    .catch((error: unknown) => {
      // Fire-and-forget observer: the next observation or scheduler tick re-projects the node,
      // so a failed persist here only delays the update. Surface it for diagnosis.
      console.warn(`[work-graph] session node refresh failed for ${graphId}:`, error);
    });
}

export function resetSessionObservationsForTests(): void {
  lastObserved.clear();
  for (const unsubscribe of hostSubscriptions.values()) unsubscribe();
  hostSubscriptions.clear();
}

export interface SessionHostPorts {
  subscribe(nodeId: string, ownerId: string, changed: () => void): () => void;
  listSessions(ownerId: string, nodeId: string): Promise<readonly ObservedSessionRow[]>;
}

const DEFAULT_HOST_PORTS: SessionHostPorts = {
  subscribe: onNativeSessionChange,
  listSessions: async (owner, executionNodeId) => {
    const result = (await routeNativeExecution(owner, Methods.NATIVE_SESSION_LIST, {
      executionNodeId,
    })) as NativeSessionListResult;
    return result.sessions.map((session) => ({ ...session, executionNodeId }));
  },
};

let hostPorts: SessionHostPorts = DEFAULT_HOST_PORTS;
const hostSubscriptions = new Map<string, () => void>();
const hostRefreshes = new Map<string, Promise<void>>();

export function setSessionHostPortsForTests(ports: SessionHostPorts | undefined): void {
  hostPorts = ports ?? DEFAULT_HOST_PORTS;
}

const hostRereads = new Set<string>();

/**
 * Re-reads one host's sessions after its native source owner publishes a change, so a worker
 * that exits while no client is viewing it still settles its node and downstream edges.
 * Coalesced per host: however many changes arrive during a read, one follow-up read runs.
 */
function refreshHost(nodeId: string, ownerId: string): Promise<void> {
  const key = `${nodeId}\u0000${ownerId}`;
  const running = hostRefreshes.get(key);
  if (running) {
    if (!hostRereads.has(key)) {
      hostRereads.add(key);
      void running.then(() => {
        hostRereads.delete(key);
        return refreshHost(nodeId, ownerId);
      });
    }
    return running;
  }
  const read = hostPorts
    .listSessions(ownerId, nodeId)
    .then((rows) => {
      for (const row of rows) observeWorkGraphSessionState({ ...row, ownerPrincipalId: ownerId });
    })
    .catch((error: unknown) => {
      // The host may be offline; the next change notification or routed read re-observes it.
      console.warn(`[work-graph] session host read failed for ${nodeId}:`, error);
    })
    .finally(() => hostRefreshes.delete(key));
  hostRefreshes.set(key, read);
  return read;
}

/** Subscribes to native lifecycle changes for every host and owner bound to a live session node. */
export function syncSessionNodeSubscriptions(): void {
  const runtime = loadedWorkGraphRuntime();
  if (!runtime) return;
  const wanted = new Map<string, readonly [string, string]>();
  for (const snapshot of runtime.allGraphs()) {
    if (snapshot.graph.status === 'archived') continue;
    for (const node of snapshot.nodes) {
      const session = node.session;
      if (!isSessionNode(node) || !session?.ownerPrincipalId) continue;
      wanted.set(`${session.executionNodeId}\u0000${session.ownerPrincipalId}`, [
        session.executionNodeId,
        session.ownerPrincipalId,
      ]);
    }
  }
  for (const [key, [nodeId, ownerId]] of wanted)
    if (!hostSubscriptions.has(key))
      hostSubscriptions.set(
        key,
        hostPorts.subscribe(nodeId, ownerId, () => void refreshHost(nodeId, ownerId)),
      );
  for (const [key, unsubscribe] of hostSubscriptions)
    if (!wanted.has(key)) {
      unsubscribe();
      hostSubscriptions.delete(key);
    }
}
