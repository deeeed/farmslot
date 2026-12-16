import type { Run } from '@farmslot/protocol';

import { lazyImport } from '../core/lazy-import.js';

// The dispatch queue imports review admission, which imports this module's callers (a cycle).
const loadDispatchQueue = lazyImport(() => import('../backlog/dispatch-queue.js'));

/**
 * A review that stops counting against its machine's capacity (idle at its posting decision,
 * stopped, or never allocated) starts any review queued behind it without waiting for a fleet change.
 */
export function wakeQueuedReviews(run: Pick<Run, 'reviewWorkspaceTarget'> | undefined): void {
  if (!run?.reviewWorkspaceTarget) return;
  loadDispatchQueue()
    .then(({ tryDispatchNext }) => tryDispatchNext())
    .catch((error: unknown) => {
      // The queue keeps the item and retries on its next trigger; this only reports the miss.
      console.error(
        `[review-workspace] queued dispatch after release failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
}
