import {
  type BacklogItem,
  type BacklogStatus,
  PARALLEL_READ_ONLY_FLOW_TYPES,
  type Run,
} from '@farmslot/protocol';

const SOFT_LINKABLE_STATUSES = new Set<BacklogStatus>(['candidate', 'ready']);

const byCreated = (a: BacklogItem, b: BacklogItem) => a.createdAt.localeCompare(b.createdAt);

/**
 * Pick the backlog item to soft-link for a direct run.
 *
 * Prefers an exact `flowType` match; when linking a read-only flow (`review-pr`
 * or `qa`), never steals an eligible item belonging to the other read-only flow.
 */
export function selectSoftLinkableBacklogItem(
  matches: readonly BacklogItem[],
  run: Pick<Run, 'flowType'>,
): BacklogItem | undefined {
  const eligible = matches.filter(
    (item) =>
      SOFT_LINKABLE_STATUSES.has(item.status) &&
      !item.runId &&
      !item.queuedQueueItemId &&
      !item.workGraphId &&
      !item.launchPlan,
  );
  const exact = eligible.filter((item) => item.flowType === run.flowType).sort(byCreated)[0];
  if (exact) return exact;
  if (PARALLEL_READ_ONLY_FLOW_TYPES.has(run.flowType)) {
    return eligible
      .filter((item) => !PARALLEL_READ_ONLY_FLOW_TYPES.has(item.flowType))
      .sort(byCreated)[0];
  }
  return eligible.sort(byCreated)[0];
}
