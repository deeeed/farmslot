import type {
  BacklogItem,
  WorkGraphProjection,
  WorkGraphSchedulerTickResult,
} from '@farmslot/protocol';

type WorkGraphNodeProjection = WorkGraphProjection['nodes'][number];

function formatReadyNodeMessage(item: BacklogItem, prefix: string): string {
  if (item.lastDispatchError) {
    return `${prefix}Ready, but enqueue failed: ${item.lastDispatchError}`;
  }
  if (item.autoDispatch === false) {
    return `${prefix}Ready with auto start off. Manual Dispatch should still enqueue — if it did not, check allowed slots and retry.`;
  }
  return `${prefix}Ready, but not queued. Review slots and dispatch config.`;
}

function formatNodeStatusMessage(
  item: BacklogItem,
  node: WorkGraphNodeProjection,
  prefix: string,
): string {
  switch (node.status) {
    case 'planned':
      return `${prefix}Graph is still planning. Activate it in WorkGraph, then dispatch this item.`;
    case 'queued':
      return `${prefix}Queued for launch. The dispatch queue will start it on an eligible slot.`;
    case 'running':
      return `${prefix}Dispatch active: the graph node is already running.`;
    case 'waiting': {
      const reason = node.waitingOn[0]?.detail;
      return reason
        ? `${prefix}Not queued yet: waiting on ${reason}.`
        : `${prefix}Not queued yet: the graph node is still waiting on upstream work.`;
    }
    case 'needs-attention': {
      const reason = node.waitingOn[0]?.detail;
      return reason
        ? `${prefix}Graph needs attention: ${reason}.`
        : `${prefix}Graph needs attention before this item can be queued.`;
    }
    case 'ready':
      return formatReadyNodeMessage(item, prefix);
    case 'succeeded':
      // Not a dispatch confirmation: nothing was started. The node keeps this
      // status after its run finishes — or after that run is deleted — so a
      // redispatch silently does nothing until the node is reset.
      return `${prefix}No run started: the graph node already succeeded. Reset it in the WorkGraph to run this item again.`;
    case 'failed':
      return `${prefix}No run started: the graph node is failed. Reset or retry it in the WorkGraph.`;
    default:
      return `${prefix}No run started: the graph node is ${node.status}. Open the WorkGraph for details.`;
  }
}

export function formatGraphSchedulerMessage(
  item: BacklogItem,
  result: WorkGraphSchedulerTickResult,
  workGraphs: readonly WorkGraphProjection[],
  prefix = '',
): string {
  const graph =
    result.graphs.find((candidate) => candidate.graph.id === item.workGraphId) ??
    workGraphs.find((candidate) => candidate.graph.id === item.workGraphId);
  if (!graph) {
    return 'Graph scheduler did not run this item. Open the linked WorkGraph and activate it if it is still planning or paused.';
  }
  if (result.graphs.every((candidate) => candidate.graph.id !== item.workGraphId)) {
    if (graph.graph.status === 'planning') {
      return 'Graph is still planning. Activate it in WorkGraph, then dispatch this item.';
    }
    if (graph.graph.status === 'paused') {
      return 'Graph is paused. Resume it in WorkGraph before dispatching this item.';
    }
  }
  const node = graph.nodes.find((candidate) => candidate.id === item.workNodeId);
  if (!node) return 'Graph scheduler ran, but the linked node was not found in the WorkGraph.';
  return formatNodeStatusMessage(item, node, prefix);
}
