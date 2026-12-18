import type {
  WorkGraphAddNodeParams,
  WorkGraphProjection,
  WorkNode,
  WorkSessionLifecycleState,
} from '@farmslot/protocol';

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

/** Last observed lifecycle per `executionNodeId/sessionId`; unchanged observations stay O(1). */
const lastObserved = new Map<string, { state: WorkSessionLifecycleState; pending: boolean }>();
const sessionKey = (executionNodeId: string, sessionId: string) =>
  `${executionNodeId}/${sessionId}`;

function applyObservation(node: WorkNode, now: string): void {
  const session = node.session;
  if (!session) return;
  const observed = lastObserved.get(sessionKey(session.executionNodeId, session.nativeSessionId));
  if (!observed) return;
  session.observedState = observed.state;
  if (observed.pending) session.pendingRequest = true;
  else delete session.pendingRequest;
  session.observedAt = now;
}

/**
 * `workGraph.addNode` with `kind: 'session'`. Session nodes never dispatch, so they may join a
 * live graph; re-adding the same `(executionNodeId, nativeSessionId)` updates the binding.
 */
export function addWorkGraphSessionNode(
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
  return commit(snapshot, originator);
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
}

/**
 * Called wherever the gateway observes a native session row (routed results and confirmed
 * lifecycle transitions). Session nodes bound to it re-project their status; nothing here
 * reads runner output.
 */
export function observeWorkGraphSessionState(row: ObservedSessionRow): void {
  if (!row.state) return;
  const key = sessionKey(row.executionNodeId ?? 'local', row.id);
  const pending = Boolean(row.pendingRequestSince);
  const previous = lastObserved.get(key);
  if (previous?.state === row.state && previous.pending === pending) return;
  lastObserved.set(key, { state: row.state, pending });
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
    })
    .catch((error: unknown) => {
      // Fire-and-forget observer: the next observation or scheduler tick re-projects the node,
      // so a failed persist here only delays the update. Surface it for diagnosis.
      console.warn(`[work-graph] session node refresh failed for ${graphId}:`, error);
    });
}

export function resetSessionObservationsForTests(): void {
  lastObserved.clear();
}
