import type { ActiveResourcePointer, ResourceRollup, SlotStatus } from '@farmslot/protocol';

import { getActiveResources, getCachedSlotResources } from './resource-manager.js';

export function computeResourceRollup(slot: SlotStatus): ResourceRollup {
  const statuses = getCachedSlotResources(slot.slot);
  if (!statuses || statuses.size === 0) return 'none';
  const pointers = getActiveResources(slot.slot);
  let running = 0;
  let stopped = 0;
  let staleHits = 0;
  let ownedMismatch = false;
  for (const [resourceId, status] of statuses) {
    if (status === 'running') {
      running++;
      const ptr: ActiveResourcePointer | undefined = pointers?.get(resourceId);
      const ptrRunId = ptr?.runId ?? null;
      if (ptrRunId && slot.currentRunId && ptrRunId !== slot.currentRunId) {
        ownedMismatch = true;
      }
    } else if (status === 'stale') {
      // stale means the process is alive but owned by a prior run — count
      // toward `running` so the rollup lands on 'stale', not 'none'.
      staleHits++;
      running++;
    } else if (status === 'stopped' || status === 'error') {
      stopped++;
    }
  }
  if (running === 0) return 'none';
  if (staleHits > 0 || ownedMismatch) return 'stale';
  if (stopped > 0) return 'partial';
  return 'coherent';
}
