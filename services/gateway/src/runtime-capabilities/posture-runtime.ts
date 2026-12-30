/**
 * Production wiring for the ADR-054 posture reconciler singleton.
 *
 * Lives in `runtime-capabilities/` so domain layers (`run-engine/`,
 * `machine-parking/`) access the reconciler without importing `methods/`.
 */
import { Events } from '@farmslot/protocol';

import {
  countProjectActiveSlotsOnMachine,
  hasQueuedSameProjectWork,
} from '../backlog/dispatch-queue.js';
import { directFenceRefusal } from '../device-control/direct-fence.js';
import { assertTargetInInventory } from '../fleet/device-inventory.js';
import { readMachinePressure } from '../fleet/pressure-read.js';
import { slotMachine } from '../fleet/slot-storage.js';
import { loadFleetStatus } from '../fleet/state.js';
import { machineParkingService } from '../machine-parking/service.js';
import { getRun, updateRun } from '../runs/store.js';

import { RunResourcePostureReconciler } from './posture.js';
import { getRuntimeCapabilityRegistry } from './registry-handle.js';

type BroadcastFn = (event: string, payload: unknown) => void;

let broadcastFn: BroadcastFn | null = null;

export function initRuntimePosture(broadcast: BroadcastFn): void {
  broadcastFn = broadcast;
}

const reconciler = new RunResourcePostureReconciler({
  getRun,
  updateRun,
  capabilityStatus: (slotId) => getRuntimeCapabilityRegistry().status({ slotId }),
  acquireCapabilities: (params) => getRuntimeCapabilityRegistry().acquireBatch(params),
  enqueueScopedClaimWaiter: (params) =>
    getRuntimeCapabilityRegistry().enqueueScopedClaimWaiter(params),
  assertTargetInInventory: async (slotId, parameters) => {
    // Before the run lets go of its device: the acquire would refuse this one as well.
    const machine = slotMachine(slotId);
    return (
      (machine ? directFenceRefusal(machine, slotId, parameters) : null) ??
      assertTargetInInventory(slotId, parameters, {
        onUnreadable: (reason) =>
          console.warn(`[runtime-posture] re-target for ${slotId} not pre-checked: ${reason}`),
      })
    );
  },
  releaseForPosture: (slotId, dispositions) =>
    getRuntimeCapabilityRegistry().releaseForPosture(slotId, dispositions),
  stopWarmProviders: (slotId, capabilityIds, ownerRunId) =>
    getRuntimeCapabilityRegistry().stopWarmProviders(slotId, capabilityIds, ownerRunId),
  releaseRunTerminal: (slotId, ownerRunId, familyId) =>
    getRuntimeCapabilityRegistry().releaseRunTerminal(slotId, ownerRunId, familyId),
  machineForSlot: async (slotId) => {
    const fleet = await loadFleetStatus();
    return fleet.slots.find((candidate) => candidate.slot === slotId)?.machine ?? null;
  },
  projectActiveSlotCountForSlot: async (slotId, project) => {
    const fleet = await loadFleetStatus();
    const slot = fleet.slots.find((candidate) => candidate.slot === slotId);
    if (!slot) return undefined;
    const count = countProjectActiveSlotsOnMachine(fleet.slots, project, slot.machine);
    return count > 0 ? count : undefined;
  },
  hasQueuedSameProjectWork: (project, machine, excludeRunId) =>
    hasQueuedSameProjectWork(project, machine, excludeRunId),
  pressureForMachine: async (machine) => {
    try {
      return await readMachinePressure(machine);
    } catch {
      // Unreachable machine pressure reads degrade to undefined without warning spam.
      return undefined;
    }
  },
  parkPreview: (params) => machineParkingService.preview(params),
  parkExecute: (params) => machineParkingService.execute(params),
  onRunUpdated: (run) => broadcastFn?.(Events.RUN_UPDATED, { run }),
});

export function getRunResourcePostureReconciler(): RunResourcePostureReconciler {
  return reconciler;
}
