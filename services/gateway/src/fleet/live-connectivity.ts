import type { ActiveResourcePointer, ResourceRollup, SlotStatus } from '@farmslot/protocol';

import { onNodeConnected } from './machine-registry.js';
import { isNodeConnected } from './node-rpc.js';
import { getActiveResources, getCachedSlotResources } from './resource-manager.js';

/** Whether a cached slot row carries a stale offline connectivity flag for `machine`. */
function isStaleOfflineSlot(slot: SlotStatus, machine?: string): boolean {
  return Boolean(
    slot.health.ssh === 'FAIL' &&
    slot.enabled &&
    slot.lifecycle !== 'disabled' &&
    !slot.missingFromPool &&
    slot.machine &&
    (machine === undefined || slot.machine === machine),
  );
}

/**
 * Live node-link connectivity supersedes a stale cached `ssh: 'FAIL'` from an earlier refresh
 * that ran while the node was restarting or unreachable.
 */
export function applyLiveConnectivityOverlay(slot: SlotStatus): void {
  if (isStaleOfflineSlot(slot) && isNodeConnected(slot.machine)) {
    slot.health = { ...slot.health, ssh: 'OK' };
  }
}

/** Base slot IDs on `machine` whose persisted status row still records `ssh: 'FAIL'`. */
export function staleOfflineSlotIds(machine: string, rows: readonly SlotStatus[]): string[] {
  return rows.filter((slot) => isStaleOfflineSlot(slot, machine)).map((slot) => slot.slot);
}

/** Advance fleet overlays immediately when a machine with stale `FAIL` rows reconnects. */
export function watchNodeConnectivityOverlay(
  getRows: () => readonly SlotStatus[],
  onChange: (slotIds: readonly string[]) => void,
): () => void {
  return onNodeConnected((machine) => {
    const ids = staleOfflineSlotIds(machine, getRows());
    if (ids.length > 0) onChange(ids);
  });
}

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
