import type { WorkGraphStatus, WorkNode } from './work-graph.js';

/** Steps that already hold a worker; live plan edits leave them where they are. */
export function isRunningWorkNode(node: Pick<WorkNode, 'status'>): boolean {
  return node.status === 'running' || node.status === 'gated';
}

/** Plan statuses that accept new steps; a settled plan is cloned instead. */
export const EDITABLE_WORK_GRAPH_STATUSES: ReadonlySet<WorkGraphStatus> = new Set([
  'planning',
  'active',
  'paused',
  'waiting',
  'needs-attention',
]);

/** Settled or archived plans `workGraph.clone` can copy into a fresh draft. */
export const CLONEABLE_WORK_GRAPH_STATUSES: ReadonlySet<WorkGraphStatus> = new Set([
  'archived',
  'done',
  'failed',
]);

/**
 * True while a step has not been handed to a worker, so it can leave a live plan. The gateway
 * also checks queue rows and recorded actions before it removes the step.
 */
export function isRemovableWorkNode(
  node: Pick<WorkNode, 'status' | 'currentRootRunId' | 'currentFamilyId' | 'latestRunId'>,
): boolean {
  return (
    node.status !== 'queued' &&
    !isRunningWorkNode(node) &&
    !node.currentRootRunId &&
    !node.currentFamilyId &&
    !node.latestRunId
  );
}

/** `workGraph.clone`: copies an archived or settled plan into a new `planning` graph. */
export interface WorkGraphCloneInput {
  graphId: string;
  /** Title of the new draft; defaults to the source title with a "(copy)" suffix. */
  title?: string;
}

export interface WorkGraphCloneNotice {
  nodeId: string;
  title: string;
  /** `skipped`: not copied. `unpinned`: slot pin dropped. `not-ready`: copied as a candidate. */
  kind: 'skipped' | 'unpinned' | 'not-ready';
  detail: string;
}
