import type { Run } from '@farmslot/protocol';

import { readSlotRow } from '../../core/state.js';
import { execSharedDeviceCommand } from '../../host-services/shared-device-slot-ops.js';
import { getRun } from '../../runs/store.js';

import { createSharedDeviceHostAdapter } from './host-adapter.js';
import type { SharedDeviceRegistryOptions } from './registry-hooks.js';

/**
 * From the first park write until a verified restore (ADR-080 B6.3), the run
 * gets no new device window. A finished or failed park admits again.
 */
export function isRunParkingForDevices(run: Pick<Run, 'park'> | undefined): boolean {
  const phase = run?.park?.phase;
  return phase !== undefined && phase !== 'restored' && phase !== 'failed';
}

/** The live gateway's window engine: host tools on the slot's machine, run-derived authority. */
export function gatewaySharedDeviceOptions(): SharedDeviceRegistryOptions {
  return {
    adapter: createSharedDeviceHostAdapter(execSharedDeviceCommand),
    slotEpochFor: async (slotId) => Number((await readSlotRow(slotId))?.slot_epoch) || 0,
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
    isRunParking: (runId) => isRunParkingForDevices(getRun(runId)),
  };
}
