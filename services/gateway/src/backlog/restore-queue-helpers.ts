import type {
  QueueItem,
  QueuePendingDecisionResolution,
  QueueRestoreTrigger,
  StackedRestackContext,
} from '@farmslot/protocol';

export interface RestoreQueueMergeTarget {
  pendingDecisionResolution?: QueuePendingDecisionResolution;
  restackContext?: StackedRestackContext;
  restoreTrigger?: QueueRestoreTrigger;
  label?: string;
  priority: number;
}

export interface RestoreQueueMergeParams {
  trigger: QueueRestoreTrigger;
  priority?: number;
  label?: string;
  pendingDecisionResolution?: QueuePendingDecisionResolution;
  restackContext?: StackedRestackContext;
}

/**
 * Merge incoming deferred-restore updates into an already-queued restore record.
 * Returns `{ changed, reoriginated }` so callers persist, broadcast, and restamp cleanly.
 */
export function mergePendingRestoreFields(
  existing: RestoreQueueMergeTarget,
  params: RestoreQueueMergeParams,
): { changed: boolean; reoriginated: boolean } {
  let changed = false;
  let reoriginated = false;
  if (params.pendingDecisionResolution && !existing.pendingDecisionResolution) {
    existing.pendingDecisionResolution = structuredClone(params.pendingDecisionResolution);
    existing.restoreTrigger = params.trigger;
    changed = true;
    reoriginated = true;
  }
  if (
    params.restackContext &&
    existing.restackContext?.dedupeKey !== params.restackContext.dedupeKey
  ) {
    existing.restackContext = structuredClone(params.restackContext);
    existing.restoreTrigger = params.trigger;
    if (params.label) existing.label = params.label;
    changed = true;
    reoriginated = true;
  }
  if (params.priority !== undefined && params.priority < existing.priority) {
    existing.priority = params.priority;
    changed = true;
  }
  return { changed, reoriginated };
}

export type MergedRestoreResult = QueueItem;
