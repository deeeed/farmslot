import type {
  BacklogItem,
  FlowType,
  WorkGraphAddNodesBatchResult,
  WorkGraphCreateResult,
  WorkGraphProjection,
  WorkGraphRemoveEdgeResult,
  WorkGraphRemoveNodeResult,
  WorkGraphReorderLaneResult,
  WorkGraphSchedulerTickResult,
  WorkGraphUpsertEdgeResult,
  WorkNode,
} from '@farmslot/protocol';
import { EDITABLE_WORK_GRAPH_STATUSES, Methods } from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';

import { buildQuickDropBatchItems, type QuickDropParsedItem } from './quick-drop-parser.js';
import { buildEdgeUpsertInput, type EdgeRelationPreset } from './work-graph-edge-presets.js';

export type { EdgeRelationPreset, EdgeRelationPresetOption } from './work-graph-edge-presets.js';
export {
  buildEdgeUpsertInput,
  EDGE_RELATION_PRESETS,
  edgeRelationPresetForEdge,
  formatGraphMutationError,
} from './work-graph-edge-presets.js';

export interface WorkGraphRpcClient {
  request<T>(method: string, params?: unknown): Promise<T>;
}

export async function reorderWorkGraphLaneRpc(
  params: {
    graphId: string;
    slotId: string | null;
    orderedNodeIds: string[];
  },
  client: WorkGraphRpcClient = gateway,
): Promise<WorkGraphReorderLaneResult> {
  return client.request<WorkGraphReorderLaneResult>(Methods.WORK_GRAPH_REORDER_LANE, params);
}

export async function upsertWorkGraphEdgeRpc(
  params: {
    graphId: string;
    fromNodeId: string;
    toNodeId: string;
    preset: EdgeRelationPreset;
    edgeId?: string;
  },
  client: WorkGraphRpcClient = gateway,
): Promise<WorkGraphUpsertEdgeResult> {
  const payload = buildEdgeUpsertInput(params);
  return client.request<WorkGraphUpsertEdgeResult>(Methods.WORK_GRAPH_UPSERT_EDGE, payload);
}

export async function removeWorkGraphEdgeRpc(
  params: {
    graphId: string;
    edgeId: string;
  },
  client: WorkGraphRpcClient = gateway,
): Promise<WorkGraphRemoveEdgeResult> {
  return client.request<WorkGraphRemoveEdgeResult>(Methods.WORK_GRAPH_REMOVE_EDGE, params);
}

export async function removeWorkGraphNodeRpc(
  params: { graphId: string; nodeId: string },
  client: WorkGraphRpcClient = gateway,
): Promise<WorkGraphRemoveNodeResult> {
  return client.request<WorkGraphRemoveNodeResult>(Methods.WORK_GRAPH_REMOVE_NODE, params);
}

export async function addQuickDropBatchRpc(
  params: {
    graphId: string;
    project: string;
    flowType: FlowType;
    items: readonly QuickDropParsedItem[];
    pinnedSlotId?: string | null;
    startingOrder?: number;
  },
  client: WorkGraphRpcClient = gateway,
): Promise<WorkGraphAddNodesBatchResult> {
  const batchItems = buildQuickDropBatchItems({
    items: params.items,
    project: params.project,
    flowType: params.flowType,
    pinnedSlotId: params.pinnedSlotId,
    startingOrder: params.startingOrder,
  });
  return client.request<WorkGraphAddNodesBatchResult>(Methods.WORK_GRAPH_ADD_NODES_BATCH, {
    graphId: params.graphId,
    items: batchItems,
  });
}

/** Plan ids derive from the title by default; blank and repeat plans need their own. */
export function newPlanId(seed: string, nowMs = Date.now()): string {
  const slug = seed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return `wg_${slug || 'plan'}-${nowMs.toString(36)}`;
}

export async function ensureProjectGraphRpc(
  params: {
    project: string;
    existingGraphs: readonly WorkGraphProjection[];
  },
  client: WorkGraphRpcClient = gateway,
): Promise<WorkGraphProjection> {
  const match = params.existingGraphs.find(
    (candidate) =>
      candidate.graph.project === params.project &&
      EDITABLE_WORK_GRAPH_STATUSES.has(candidate.graph.status),
  );
  if (match) return match;
  const created = await client.request<WorkGraphCreateResult>(Methods.WORK_GRAPH_CREATE, {
    project: params.project,
    title: `${params.project} plan`,
    defaultForProject: params.project,
    // Settled plans keep their ids, so the title alone can name an existing plan.
    ...(params.existingGraphs.some((candidate) => candidate.graph.project === params.project)
      ? { id: newPlanId(params.project) }
      : {}),
  });
  return created.graph;
}

export function formatSchedulerTickMessage(options: {
  graph: WorkGraphProjection;
  node: WorkNode;
  result: WorkGraphSchedulerTickResult;
  backlogById: Map<string, BacklogItem>;
  prefix?: string;
}): string {
  const { graph, node, result, backlogById, prefix = '' } = options;
  const nextGraph =
    result.graphs.find((candidate) => candidate.graph.id === graph.graph.id) ?? graph;
  const nextNode = nextGraph?.nodes.find((candidate) => candidate.id === node.id);
  if (result.graphs.every((candidate) => candidate.graph.id !== graph.graph.id)) {
    if (nextGraph.graph.status === 'planning') {
      return 'This plan is still a draft. Start it before dispatching this step.';
    }
    if (nextGraph.graph.status === 'paused') {
      return 'This plan is paused. Resume it before dispatching this step.';
    }
    return 'The scheduler did not run this plan. Start it if it is a draft or paused.';
  }
  if (!nextNode) return 'Scheduler ran, but the selected step was not found afterward.';
  if (nextNode.status === 'planned') {
    return `${prefix}This plan is still a draft. Start it before dispatching this step.`;
  }
  if (nextNode.status === 'queued') {
    return `${prefix}Queued for launch. The dispatch queue will start it on an eligible slot.`;
  }
  if (nextNode.status === 'running') {
    return `${prefix}Dispatch active: this step has an active run.`;
  }
  if (nextNode.status === 'waiting') {
    const reason = nextNode.waitingOn[0]?.detail;
    return reason
      ? `${prefix}Not queued yet: waiting on ${reason}.`
      : `${prefix}Not queued yet: this step is still waiting on earlier work.`;
  }
  if (nextNode.status === 'needs-attention') {
    const reason = nextNode.waitingOn[0]?.detail;
    return reason
      ? `${prefix}Needs attention: ${reason}.`
      : `${prefix}Needs attention before it can be queued.`;
  }
  if (nextNode.status === 'ready') {
    const item = nextNode.backlogItemId ? backlogById.get(nextNode.backlogItemId) : undefined;
    if (item?.lastDispatchError) {
      return `${prefix}Ready, but enqueue failed: ${item.lastDispatchError}`;
    }
    if (item?.autoDispatch === false) {
      return `${prefix}Ready with auto start off. Manual Dispatch should still enqueue — if it did not, check allowed slots and retry.`;
    }
    return `${prefix}Ready, but not queued. Review slots and dispatch config.`;
  }
  return `${prefix}Checked: ${nextNode.status}.`;
}
