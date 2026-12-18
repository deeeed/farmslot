import type { RunListRow, WorkGraphProjection, WorkNode, WorkNodeStatus } from '@farmslot/protocol';
import { workNodeSessionRoute } from '@farmslot/protocol';

import type {
  WorkGraphExecutionStatus,
  WorkGraphNodeBlocker,
  WorkGraphNodeExecutionView,
} from './work-graph-execution-overlay.js';

/**
 * Execution views for nodes that never dispatch through the backlog: external references and
 * ADR-078 session nodes. Session status is the gateway projection on `node.status`; the UI only
 * maps it onto the overlay vocabulary and never infers state from session output.
 */
export function workGraphSessionNodeTitle(node: WorkNode): string {
  return node.session?.label?.trim() || node.session?.nativeSessionId.slice(0, 8) || node.id;
}

export function workGraphSessionRoleLabel(node: WorkNode): string {
  return node.session?.role ?? 'session';
}

function sessionExecutionStatus(node: WorkNode): WorkGraphExecutionStatus {
  const status: WorkNodeStatus = node.status;
  if (status === 'waiting') return 'dependency-blocked';
  if (status === 'planned') return node.waitingOn.length ? 'dependency-blocked' : 'ready';
  return status;
}

function sessionSummary(node: WorkNode, run: RunListRow | undefined): string {
  const session = node.session;
  const parts = [
    `${workGraphSessionRoleLabel(node)} session`,
    session?.observedState ?? 'not observed yet',
    session?.pendingRequest ? 'waiting on your answer' : '',
    run
      ? `run ${run.status}`
      : session?.observedRunStatus
        ? `run ${session.observedRunStatus}`
        : '',
  ];
  return parts.filter(Boolean).join(' · ');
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
    title: node.reference?.title ?? node.id,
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
    title: workGraphSessionNodeTitle(node),
    project: run?.project ?? graph.graph.project,
    executionStatus: sessionExecutionStatus(node),
    summary: sessionSummary(node, run),
    blockers: sessionBlockers(node),
    ...(run ? { run } : {}),
    visibleCandidateSlots: [],
    editableConfig: false,
  };
}

export interface WorkGraphSessionNodeLink {
  kind: 'session' | 'run' | 'slot';
  label: string;
  href: string;
}

/** One-click destinations for a session node: its chat, then its run and slot when known. */
export function workGraphSessionNodeLinks(node: WorkNode): WorkGraphSessionNodeLink[] {
  const session = node.session;
  if (node.kind !== 'session' || !session) return [];
  const links: WorkGraphSessionNodeLink[] = [
    { kind: 'session', label: 'Open chat', href: workNodeSessionRoute(session) },
  ];
  if (session.runId)
    links.push({
      kind: 'run',
      label: 'Open run',
      href: `#run/${encodeURIComponent(session.runId)}`,
    });
  if (session.slotId)
    links.push({
      kind: 'slot',
      label: 'Open slot',
      href: `#slot/${encodeURIComponent(session.slotId)}`,
    });
  return links;
}
