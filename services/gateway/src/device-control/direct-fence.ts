import type { DeviceInventoryRefusal } from '@farmslot/protocol';

import { reachesEntry } from '../fleet/device-fleet-model.js';

import { directlyFencedEntries } from './fence.js';
import { leaseDevices } from './slot-devices.js';

/** Why a run may not be sent to a device: a person controls it, and no slot's fence covers it. */
export function directFenceRefusal(
  machine: string,
  slotId: string,
  target: Record<string, unknown>,
): DeviceInventoryRefusal | null {
  const wanted = leaseDevices({ slotId, machine, resourceId: 'target' }, target);
  const held = directlyFencedEntries(machine).find((entry) =>
    wanted.some((device) => reachesEntry(device, entry)),
  );
  if (!held) return null;
  return {
    code: 'device-controlled-by-person',
    machine,
    key: held.key,
    identity: held.identity,
    nearest: [],
    reason: `DEVICE_FENCED_FOR_HUMAN: a person controls ${held.name} on ${machine}; release it first.`,
  };
}
