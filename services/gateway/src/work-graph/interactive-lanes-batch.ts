import {
  type BacklogItem,
  isRunningWorkNode,
  isTerminalRunStatus,
  normalizeRunTags,
  type WorkGraphAddNodesBatchParams,
  type WorkGraphAddNodesBatchResult,
  type WorkGraphBatchNodeInput,
  type WorkGraphReorderLaneParams,
  type WorkGraphReorderLaneResult,
  type WorkNode,
} from '@farmslot/protocol';

import { getQueueSnapshot, updateItem as updateQueueItem } from '../backlog/dispatch-queue.js';
import {
  attachBacklogItemToWorkNode,
  createBacklogItem,
  deleteBacklogItem,
  detachBacklogItemFromWorkNode,
  getBacklogItemSnapshot,
  updateBacklogItem,
} from '../backlog/store.js';
import { getRun } from '../runs/store.js';
import type { WorkOriginator } from '../security/work-originator.js';

import {
  assertMutableWorkGraph,
  invalidWorkGraphParams,
  shouldReconcileAfterEdgeMutation,
  type WorkGraphRecord,
  type WorkGraphStoreRuntime,
} from './interactive-edges.js';
import { assertAcceptsNewSteps, initialNodeStatus } from './interactive-nodes.js';

interface LaneRollbackEntry {
  node: WorkNode;
  previousPinnedSlotId?: string;
  previousLaneOrder?: number;
  previousUpdatedAt: string;
  backlogItemId: string;
  previousPriority: number;
  previousAllowedSlots: string[] | null;
  queueItem?: {
    id: string;
    previousPriority: number;
    previousSlotId: string | null;
    previousAllowedSlots: string[] | null;
  };
}

function captureLaneEntries(
  snapshot: WorkGraphRecord,
  orderedNodeIds: readonly string[],
): LaneRollbackEntry[] {
  const queue = getQueueSnapshot();
  return orderedNodeIds.map((nodeId) => {
    const node = snapshot.nodes.find((candidate) => candidate.id === nodeId);
    if (!node) throw new Error(`Work node not found: ${nodeId}`);
    if (node.kind !== 'backlog' || !node.backlogItemId) {
      invalidWorkGraphParams(
        `Work node ${nodeId} is not a backlog node and cannot be pinned to a lane`,
      );
    }
    const item = getBacklogItemSnapshot(node.backlogItemId);
    if (!item) throw new Error(`Backlog item not found: ${node.backlogItemId}`);
    const queued = queue.find(
      (candidate) =>
        candidate.workGraphId === snapshot.graph.id &&
        candidate.workNodeId === node.id &&
        candidate.status === 'queued',
    );
    return {
      node,
      previousPinnedSlotId: node.pinnedSlotId,
      previousLaneOrder: node.laneOrder,
      previousUpdatedAt: node.updatedAt,
      backlogItemId: item.id,
      previousPriority: item.priority,
      previousAllowedSlots: item.allowedSlots ? [...item.allowedSlots] : null,
      ...(queued
        ? {
            queueItem: {
              id: queued.id,
              previousPriority: queued.priority,
              previousSlotId: queued.requestedSlotId ?? queued.slotId ?? null,
              previousAllowedSlots: queued.allowedSlots ? [...queued.allowedSlots] : null,
            },
          }
        : {}),
    };
  });
}

function logRollbackError(context: string, err: unknown): void {
  const detail = err instanceof Error ? err.message : String(err);
  console.error(`[work-graph] rollback failed (${context}): ${detail}`);
}

async function rollbackLaneReorder(
  applied: readonly LaneRollbackEntry[],
  originator: WorkOriginator,
): Promise<void> {
  for (const entry of [...applied].reverse()) {
    if (entry.previousPinnedSlotId !== undefined)
      entry.node.pinnedSlotId = entry.previousPinnedSlotId;
    else delete entry.node.pinnedSlotId;
    if (entry.previousLaneOrder !== undefined) entry.node.laneOrder = entry.previousLaneOrder;
    else delete entry.node.laneOrder;
    entry.node.updatedAt = entry.previousUpdatedAt;
    await updateBacklogItem(
      {
        itemId: entry.backlogItemId,
        priority: entry.previousPriority,
        allowedSlots: entry.previousAllowedSlots,
      },
      originator,
    ).catch((err) => logRollbackError(`backlog ${entry.backlogItemId}`, err));
    if (!entry.queueItem) continue;
    try {
      updateQueueItem(
        {
          itemId: entry.queueItem.id,
          priority: entry.queueItem.previousPriority,
          slotId: entry.queueItem.previousSlotId,
          allowedSlots: entry.queueItem.previousAllowedSlots,
        },
        originator,
      );
    } catch (err) {
      logRollbackError(`queue ${entry.queueItem.id}`, err);
    }
  }
}

/** Steps that already hold a worker keep their slot and order; only their neighbours move. */
function movableLaneEntries(
  entries: readonly LaneRollbackEntry[],
  targetSlotId: string | null,
): LaneRollbackEntry[] {
  return entries.filter(({ node, previousPinnedSlotId }) => {
    const run = node.latestRunId ? getRun(node.latestRunId) : undefined;
    const executing =
      isRunningWorkNode(node) || (run !== undefined && !isTerminalRunStatus(run.status));
    if (!executing) return true;
    if ((previousPinnedSlotId ?? null) !== targetSlotId)
      throw new Error(`Step ${node.id} is already running and cannot move to another lane`);
    return false;
  });
}

export async function reorderWorkGraphLaneInteractive(
  runtime: WorkGraphStoreRuntime,
  params: WorkGraphReorderLaneParams,
  originator?: WorkOriginator,
): Promise<WorkGraphReorderLaneResult> {
  if (!params?.graphId?.trim() || !Array.isArray(params.orderedNodeIds)) {
    invalidWorkGraphParams('workGraph.reorderLane requires graphId and orderedNodeIds');
  }
  if (params.slotId !== null && (typeof params.slotId !== 'string' || !params.slotId.trim())) {
    invalidWorkGraphParams('workGraph.reorderLane slotId must be null or a non-empty string');
  }
  const targetSlotId = params.slotId === null ? null : params.slotId.trim();
  const orderedNodeIds = params.orderedNodeIds.map((id) =>
    typeof id === 'string' ? id.trim() : '',
  );
  if (orderedNodeIds.some((id) => !id) || new Set(orderedNodeIds).size !== orderedNodeIds.length) {
    invalidWorkGraphParams(
      'workGraph.reorderLane orderedNodeIds must contain unique non-empty node IDs',
    );
  }
  return runtime.withMutation(async () => {
    const snapshot = runtime.requireGraph(params.graphId);
    assertMutableWorkGraph(snapshot, 'workGraph.reorderLane');
    const entries = movableLaneEntries(captureLaneEntries(snapshot, orderedNodeIds), targetSlotId);
    const effectiveOriginator: WorkOriginator = originator ??
      snapshot.originator ?? { kind: 'system' };
    const now = new Date().toISOString();
    const applied: LaneRollbackEntry[] = [];
    try {
      for (const [index, entry] of entries.entries()) {
        const priority = (index + 1) * 10;
        const allowedSlots = targetSlotId ? [targetSlotId] : null;
        await updateBacklogItem(
          { itemId: entry.backlogItemId, priority, allowedSlots },
          effectiveOriginator,
        );
        if (entry.queueItem) {
          updateQueueItem(
            { itemId: entry.queueItem.id, priority, slotId: targetSlotId, allowedSlots },
            effectiveOriginator,
          );
        }
        if (targetSlotId) entry.node.pinnedSlotId = targetSlotId;
        else delete entry.node.pinnedSlotId;
        entry.node.laneOrder = priority;
        entry.node.updatedAt = now;
        applied.push(entry);
      }
      snapshot.graph.updatedAt = now;
      runtime.restampWorkGraph(snapshot, originator);
      await runtime.persistNow(snapshot);
      runtime.emit(snapshot);
    } catch (err) {
      await rollbackLaneReorder(applied, effectiveOriginator);
      throw err;
    }
    return {
      graph: runtime.project(snapshot),
      slotId: targetSlotId,
      orderedNodeIds,
    };
  });
}

interface PreparedBatchEntry {
  kind: 'backlog' | 'reference';
  item: WorkGraphBatchNodeInput;
  explicitId?: string;
  pinnedSlotId?: string;
  laneOrder?: number;
}

function validateReferenceBatchEntry(item: WorkGraphBatchNodeInput): void {
  if (item.backlogItemId || item.createBacklog) {
    invalidWorkGraphParams('Reference work nodes cannot set backlogItemId or createBacklog');
  }
  if (!item.reference?.title?.trim() || !item.reference.ref?.trim() || !item.reference.status) {
    invalidWorkGraphParams(
      'Reference work nodes require reference.title, reference.ref, and reference.status',
    );
  }
}

function validateBacklogBatchEntry(
  runtime: WorkGraphStoreRuntime,
  snapshot: WorkGraphRecord,
  item: WorkGraphBatchNodeInput,
  index: number,
  seenBacklogIds: Set<string>,
): void {
  if (item.createBacklog) {
    if (item.backlogItemId) {
      invalidWorkGraphParams('Specify either backlogItemId or createBacklog, not both');
    }
    if (
      item.createBacklog.project !== undefined &&
      item.createBacklog.project.trim() !== snapshot.graph.project
    ) {
      invalidWorkGraphParams(
        `Batch backlog item project must match work graph project ${snapshot.graph.project}`,
      );
    }
    if (!item.createBacklog.title?.trim()) {
      invalidWorkGraphParams(`items[${index}].createBacklog.title is required`);
    }
    return;
  }
  if (!item.backlogItemId) {
    invalidWorkGraphParams('Backlog work nodes require backlogItemId or createBacklog');
  }
  if (seenBacklogIds.has(item.backlogItemId)) {
    throw new Error(`Backlog item ${item.backlogItemId} is already attached to this graph`);
  }
  runtime.assertBacklogAvailableForNode(item.backlogItemId, snapshot.graph.id);
  if (!getBacklogItemSnapshot(item.backlogItemId)) {
    throw new Error(`Backlog item not found: ${item.backlogItemId}`);
  }
  seenBacklogIds.add(item.backlogItemId);
}

function validateSingleBatchEntry(
  runtime: WorkGraphStoreRuntime,
  snapshot: WorkGraphRecord,
  item: WorkGraphBatchNodeInput,
  index: number,
  seenNodeIds: Set<string>,
  seenBacklogIds: Set<string>,
): PreparedBatchEntry {
  if (!item || typeof item !== 'object') {
    invalidWorkGraphParams(`items[${index}] must be an object`);
  }
  const kind = item.kind ?? (item.reference ? 'reference' : 'backlog');
  if (kind === 'session')
    invalidWorkGraphParams(`items[${index}]: add session nodes with workGraph.addNode`);
  const pinnedSlotId = item.pinnedSlotId?.trim();
  if (item.pinnedSlotId !== undefined && !pinnedSlotId) {
    invalidWorkGraphParams(`items[${index}].pinnedSlotId must be a non-empty string`);
  }
  if (item.laneOrder !== undefined && (!Number.isFinite(item.laneOrder) || item.laneOrder < 0)) {
    invalidWorkGraphParams(`items[${index}].laneOrder must be a non-negative finite number`);
  }
  if (item.id !== undefined) {
    const normalized = runtime.normalizeId('wn', item.id);
    if (seenNodeIds.has(normalized)) throw new Error(`Work node already exists: ${normalized}`);
    seenNodeIds.add(normalized);
  }
  if (kind === 'reference') {
    validateReferenceBatchEntry(item);
  } else {
    validateBacklogBatchEntry(runtime, snapshot, item, index, seenBacklogIds);
  }
  return { kind, item, explicitId: item.id?.trim(), pinnedSlotId, laneOrder: item.laneOrder };
}

interface BatchRollbackState {
  attachedPairs: Array<{ itemId: string; nodeId: string }>;
  createdBacklogIds: string[];
  updatedExistingBacklog: Array<{
    itemId: string;
    previousPriority: number;
    previousAllowedSlots: string[] | null;
  }>;
}

async function rollbackBatchNodes(
  graphId: string,
  state: BatchRollbackState,
  originator: WorkOriginator | undefined,
  effectiveOriginator: WorkOriginator,
): Promise<void> {
  for (const pair of [...state.attachedPairs].reverse()) {
    await detachBacklogItemFromWorkNode(
      { itemId: pair.itemId, graphId, nodeId: pair.nodeId },
      originator,
    ).catch((err) => logRollbackError(`detach ${pair.itemId}`, err));
  }
  for (const prev of [...state.updatedExistingBacklog].reverse()) {
    await updateBacklogItem(
      {
        itemId: prev.itemId,
        priority: prev.previousPriority,
        allowedSlots: prev.previousAllowedSlots,
      },
      effectiveOriginator,
    ).catch((err) => logRollbackError(`restore backlog ${prev.itemId}`, err));
  }
  for (const backlogId of [...state.createdBacklogIds].reverse()) {
    await deleteBacklogItem(backlogId).catch((err) =>
      logRollbackError(`delete backlog ${backlogId}`, err),
    );
  }
}

async function resolveBatchBacklogItem(
  snapshot: WorkGraphRecord,
  entry: PreparedBatchEntry,
  effectiveOriginator: WorkOriginator,
  rollback: BatchRollbackState,
): Promise<BacklogItem | undefined> {
  if (entry.kind !== 'backlog') return undefined;
  if (entry.item.createBacklog) {
    const created = await createBacklogItem(
      {
        ...entry.item.createBacklog,
        project: snapshot.graph.project,
        status: entry.item.createBacklog.status ?? 'ready',
        ...(entry.pinnedSlotId ? { allowedSlots: [entry.pinnedSlotId] } : {}),
        ...(entry.laneOrder !== undefined ? { priority: entry.laneOrder } : {}),
      },
      effectiveOriginator,
    );
    rollback.createdBacklogIds.push(created.item.id);
    return created.item;
  }
  const existing = entry.item.backlogItemId
    ? (getBacklogItemSnapshot(entry.item.backlogItemId) ?? undefined)
    : undefined;
  if (!existing || (entry.pinnedSlotId === undefined && entry.laneOrder === undefined)) {
    return existing;
  }
  const priorPriority = existing.priority;
  const priorAllowedSlots = existing.allowedSlots ? [...existing.allowedSlots] : null;
  const updated = await updateBacklogItem(
    {
      itemId: existing.id,
      ...(entry.pinnedSlotId !== undefined ? { allowedSlots: [entry.pinnedSlotId] } : {}),
      ...(entry.laneOrder !== undefined ? { priority: entry.laneOrder } : {}),
    },
    effectiveOriginator,
  );
  rollback.updatedExistingBacklog.push({
    itemId: existing.id,
    previousPriority: priorPriority,
    previousAllowedSlots: priorAllowedSlots,
  });
  return updated.item;
}

function buildBatchWorkNode(
  snapshot: WorkGraphRecord,
  entry: PreparedBatchEntry,
  nodeId: string,
  backlogItem: BacklogItem | undefined,
  now: string,
): WorkNode {
  const derivedSlot =
    entry.pinnedSlotId ??
    (backlogItem?.allowedSlots?.length === 1 ? backlogItem.allowedSlots[0] : undefined);
  const tags = normalizeRunTags(entry.item.tags ?? backlogItem?.tags);
  return {
    id: nodeId,
    graphId: snapshot.graph.id,
    kind: entry.kind,
    ...(backlogItem ? { backlogItemId: backlogItem.id } : {}),
    ...(entry.kind === 'reference'
      ? {
          reference: {
            ...entry.item.reference!,
            title: entry.item.reference!.title.trim(),
            ref: entry.item.reference!.ref.trim(),
            status: entry.item.reference!.status,
            labels: normalizeRunTags(entry.item.reference!.labels),
          },
        }
      : {}),
    ...(tags.length ? { tags } : {}),
    ...(derivedSlot ? { pinnedSlotId: derivedSlot } : {}),
    ...(entry.laneOrder !== undefined ? { laneOrder: entry.laneOrder } : {}),
    status: initialNodeStatus(snapshot, entry.item.reference?.status),
    waitingOn: [],
    ...(entry.item.onFailure ? { onFailure: entry.item.onFailure } : {}),
    updatedAt: now,
  };
}

export async function addWorkGraphNodesBatchInteractive(
  runtime: WorkGraphStoreRuntime,
  params: WorkGraphAddNodesBatchParams,
  originator?: WorkOriginator,
): Promise<WorkGraphAddNodesBatchResult> {
  if (!params?.graphId?.trim() || !Array.isArray(params.items) || params.items.length === 0) {
    invalidWorkGraphParams('workGraph.addNodesBatch requires graphId and a non-empty items array');
  }
  const committed = await runtime.withMutation(async () => {
    const snapshot = runtime.requireGraph(params.graphId);
    assertAcceptsNewSteps(snapshot, 'workGraph.addNodesBatch');
    const seenNodeIds = new Set(snapshot.nodes.map((node) => node.id));
    const seenBacklogIds = new Set(
      snapshot.nodes.map((node) => node.backlogItemId).filter((id): id is string => Boolean(id)),
    );
    const prepared = params.items.map((item, index) =>
      validateSingleBatchEntry(runtime, snapshot, item, index, seenNodeIds, seenBacklogIds),
    );
    const effectiveOriginator: WorkOriginator = originator ??
      snapshot.originator ?? { kind: 'system' };
    const usedIds = new Set(snapshot.nodes.map((node) => node.id));
    const now = new Date().toISOString();
    const createdNodes: WorkNode[] = [];
    const rollback: BatchRollbackState = {
      attachedPairs: [],
      createdBacklogIds: [],
      updatedExistingBacklog: [],
    };
    try {
      for (const entry of prepared) {
        const backlogItem = await resolveBatchBacklogItem(
          snapshot,
          entry,
          effectiveOriginator,
          rollback,
        );
        const title = entry.kind === 'reference' ? entry.item.reference!.title : backlogItem!.title;
        const seed =
          entry.kind === 'reference'
            ? `${title}-${entry.item.reference!.kind}-${entry.item.reference!.ref}`
            : `${title}-${backlogItem!.id}`;
        const nodeId = runtime.normalizeId('wn', entry.explicitId, seed);
        if (usedIds.has(nodeId)) throw new Error(`Work node already exists: ${nodeId}`);
        usedIds.add(nodeId);
        if (backlogItem) {
          await attachBacklogItemToWorkNode(
            { itemId: backlogItem.id, graphId: snapshot.graph.id, nodeId },
            originator,
          );
          rollback.attachedPairs.push({ itemId: backlogItem.id, nodeId });
        }
        createdNodes.push(buildBatchWorkNode(snapshot, entry, nodeId, backlogItem, now));
      }
      snapshot.nodes.push(...createdNodes);
      snapshot.graph.updatedAt = now;
      runtime.restampWorkGraph(snapshot, originator);
      await runtime.persistNow(snapshot);
      runtime.emit(snapshot);
    } catch (err) {
      await rollbackBatchNodes(snapshot.graph.id, rollback, originator, effectiveOriginator);
      throw err;
    }
    return {
      createdNodeIds: createdNodes.map((node) => node.id),
      reconcile: shouldReconcileAfterEdgeMutation(snapshot.graph.status),
    };
  });
  if (committed.reconcile) await runtime.schedulerTick({ graphId: params.graphId });
  return {
    graph: runtime.project(runtime.requireGraph(params.graphId)),
    createdNodeIds: committed.createdNodeIds,
  };
}
