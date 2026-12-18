import type { RunListRow, WorkGraphProjection, WorkNode, WorkNodeStatus } from '@farmslot/protocol';
import { workGraphNodeTitle, workGraphSessionMeta } from '@farmslot/protocol';

import type {
  WorkGraphExecutionStatus,
  WorkGraphNodeBlocker,
  WorkGraphNodeExecutionView,
} from './work-graph-execution-overlay.js';

/**
 * Command Center overlay mapping for nodes that never dispatch through the backlog: external
 * references and ADR-078 session nodes. Titles, session meta and links come from the shared
 * `work-graph-node-views` model; session status is the gateway projection on `node.status`.
 */
function sessionExecutionStatus(node: WorkNode): WorkGraphExecutionStatus {
  const status: WorkNodeStatus = node.status;
  if (status === 'waiting') return 'dependency-blocked';
  if (status === 'planned') return node.waitingOn.length ? 'dependency-blocked' : 'ready';
  return status;
}

function sessionBlockers(node: WorkNode): WorkGraphNodeBlocker[] {
  const blockers: WorkGraphNodeBlocker[] = node.waitingOn.map((reason) => ({
    kind: reason.upstreamNodeId ? 'dependency' : 'policy',
    severity: reason.kind === 'manual-gate' ? 'blocking' : 'info',
    message: reason.detail,
  }));
  if (node.session?.pendingRequest)
    blockers.push({
      kind: 'run',
      severity: 'warning',
      message: 'The session is waiting on an operator answer.',
    });
  return blockers;
}

function referenceView(
  graph: WorkGraphProjection,
  node: WorkNode,
): Omit<WorkGraphNodeExecutionView, 'graphId' | 'nodeId' | 'kind' | 'graphStatus'> {
  const status = node.reference?.status ?? 'unknown';
  return {
    title: workGraphNodeTitle(node),
    project: node.reference?.project ?? graph.graph.project,
    executionStatus: 'reference',
    summary: `Reference ${status}`,
    blockers:
      status === 'satisfied' || status === 'waived'
        ? []
        : [
            {
              kind: 'reference',
              severity: status === 'failed' || status === 'blocked' ? 'blocking' : 'info',
              message: `Reference is ${status}.`,
            },
          ],
    visibleCandidateSlots: [],
    editableConfig: false,
  };
}

/** Reference or session view, or `undefined` for backlog nodes. */
export function buildNonBacklogNodeView(
  graph: WorkGraphProjection,
  node: WorkNode,
  runs: readonly RunListRow[],
  matchedRun: RunListRow | undefined,
): WorkGraphNodeExecutionView | undefined {
  const base = {
    graphId: graph.graph.id,
    nodeId: node.id,
    kind: node.kind,
    graphStatus: node.status,
  };
  if (node.kind === 'reference') return { ...base, ...referenceView(graph, node) };
  if (node.kind !== 'session') return undefined;
  const runId = node.session?.runId;
  const run = (runId ? runs.find((candidate) => candidate.id === runId) : undefined) ?? matchedRun;
  return {
    ...base,
    title: workGraphNodeTitle(node),
    project: run?.project ?? graph.graph.project,
    executionStatus: sessionExecutionStatus(node),
    summary: workGraphSessionMeta(node, run?.status),
    blockers: sessionBlockers(node),
    ...(run ? { run } : {}),
    visibleCandidateSlots: [],
    editableConfig: false,
  };
}
