import type { MachineParkPhase } from '@farmslot/protocol';

import { markReisolated } from '../../device-control/human-interventions.js';
import { execSharedDeviceCommand } from '../../host-services/shared-device-slot-ops.js';
import { getRun } from '../../runs/store.js';

import { currentSlotEpoch } from './gateway-guard.js';
import { createSharedDeviceHostAdapter } from './host-adapter.js';
import type { SharedDeviceRegistryOptions } from './registry-hooks.js';

// Park phases from the first park write up to `parked`, and a park cancel in flight.
const PARKING_PHASES = new Set<MachineParkPhase>([
  'intent-persisted',
  'orchestration-pausing',
  'orchestration-paused',
  'runner-stopping',
  'runner-stopped',
  'resources-stopping',
  'parked',
  'cancelling',
]);

/**
 * From the first park write until the restore starts (ADR-080 B6.3), the run
 * gets no new device window. `resources-restoring` admits: restore rebinds the
 * slot first, so the window binds to the restored slot epoch.
 */
export function isRunParkingForDevices(phase: MachineParkPhase | undefined): boolean {
  return phase !== undefined && PARKING_PHASES.has(phase);
}

/** The live gateway's window engine: host tools on the slot's machine, run-derived authority. */
export function gatewaySharedDeviceOptions(): SharedDeviceRegistryOptions {
  return {
    adapter: createSharedDeviceHostAdapter(execSharedDeviceCommand),
    slotEpochFor: currentSlotEpoch,
    // Server-derived from the run record only; never from request parameters.
    authorityForRun: (runId, now) => {
      const run = getRun(runId);
      return run?.createdByPrincipalId
        ? {
            kind: 'principal',
            principalId: run.createdByPrincipalId,
            principalGeneration: run.createdByPrincipalGeneration ?? 0,
          }
        : { kind: 'legacy-unattributed', adoptedAt: now };
    },
    isRunParking: (runId) => isRunParkingForDevices(getRun(runId)?.park?.phase),
    onWindowAdmitted: markReisolated,
  };
}
