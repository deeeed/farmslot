// direct-capture-guard.ts — A stream of a device no slot owns ends when a slot or a run takes it.
import type { DeviceInventoryEntry } from '@farmslot/protocol';

import { type AddressedDevice, directSlotDevice } from '../device-control/slot-devices.js';
import { assertDirectDevice, directUseEnded } from '../fleet/device-fleet-inventory.js';
import { resourceRevisions } from '../resources/revisions.js';

export interface DirectCapture {
  device: AddressedDevice;
  entry: DeviceInventoryEntry;
}

const OWNERSHIP = new Set(['slots', 'capabilities', 'capability-claims']);
const guarded = new Map<string, DirectCapture & { end: () => void }>();
let checking: Promise<void> | undefined;
let changed = false;
let watching = false;

/** Every viewer is checked, also one that joins a running capture. Undefined for a slot's device. */
export async function admitDirectCapture(
  slotId: string,
  resourceId: string | undefined,
): Promise<DirectCapture | undefined> {
  const device = directSlotDevice({ slotId, resourceId });
  return device && { device, entry: await assertDirectDevice(device) };
}

async function endTaken(): Promise<void> {
  do {
    changed = false;
    for (const [key, capture] of [...guarded]) {
      const reason = await directUseEnded(capture.device, capture.entry);
      if (!reason || guarded.get(key) !== capture) continue;
      console.log(`[screen] ending direct stream ${key}: ${reason}`);
      capture.end();
    }
  } while (changed);
}

/** One check at a time: a busy farm changes its slots several times a second. */
function recheck(): void {
  changed = true;
  checking ??= endTaken()
    .catch((error: unknown) => console.error(`[screen] direct stream check failed: ${error}`))
    .finally(() => {
      checking = undefined;
    });
}

export function guardDirectCapture(key: string, capture: DirectCapture, end: () => void): void {
  guarded.set(key, { ...capture, end });
  if (!watching) {
    watching = true;
    resourceRevisions.subscribe(({ changes }) => {
      if (guarded.size && changes.some(({ key: { family } }) => OWNERSHIP.has(family))) recheck();
    });
  }
  // The capture took a while to start, and a slot may have taken the device meanwhile.
  recheck();
}

export const releaseDirectCapture = (key: string): boolean => guarded.delete(key);
