// dispatch/disk-floor.ts — a node under the dispatch disk floor takes no new run. Automatic
// selection skips it; a run pinned to it, or whose every candidate node is under the floor,
// fails at find-slot with an infra reason before any worker or model is started.
import {
  diskFloorReason,
  dispatchDiskFreeBytes,
  type Run,
  type SlotStatus,
} from '@farmslot/protocol';

import { dispatchDiskFloorBytes } from '../fleet/node-disk.js';
import { getMachineHealth } from '../fleet/node-health.js';

export class DispatchDiskFloorError extends Error {
  readonly code = 'DISPATCH_DISK_FLOOR';
}

/** Why `machine` takes no new run for lack of disk; null when it can or has not reported bytes. */
export function machineDiskFloorBlocker(
  machine: string,
  floor = dispatchDiskFloorBytes(),
): string | null {
  const health = getMachineHealth(machine);
  const free = health?.online ? dispatchDiskFreeBytes(health.system) : undefined;
  if (free === undefined || !floor || free >= floor) return null;
  return diskFloorReason(machine, free, floor);
}

/**
 * Refuses a run whose pinned slot, or every candidate slot, sits on a node under the floor.
 * `candidates` are the project slots the run may use; busy ones count, since waiting for
 * them cannot free disk.
 */
export function assertDispatchDiskRoom(
  candidates: readonly Pick<SlotStatus, 'slot' | 'machine'>[],
  pinnedSlotId: string | undefined,
): void {
  const pinned = pinnedSlotId ? candidates.find((slot) => slot.slot === pinnedSlotId) : undefined;
  if (pinned) {
    const reason = machineDiskFloorBlocker(pinned.machine);
    if (reason)
      throw new DispatchDiskFloorError(
        `Dispatch refused (infra): slot ${pinned.slot} is pinned, but ${reason}.`,
      );
    return;
  }
  const machines = [...new Set(candidates.map((slot) => slot.machine))];
  const reasons = machines.map((machine) => machineDiskFloorBlocker(machine));
  if (machines.length > 0 && reasons.every(Boolean))
    throw new DispatchDiskFloorError(
      `Dispatch refused (infra): every candidate node is under the dispatch disk floor. ${reasons.join('. ')}.`,
    );
}

/** {@link assertDispatchDiskRoom} over the project slots a run may use. */
export function assertRunDiskRoom(
  run: Pick<Run, 'project' | 'slotId' | 'allowedSlots'>,
  slots: readonly Pick<SlotStatus, 'slot' | 'machine' | 'project' | 'enabled' | 'lifecycle'>[],
): void {
  const allowed = run.allowedSlots?.length ? new Set(run.allowedSlots) : null;
  // A disabled slot can never take the run, so its node's free space cannot excuse a full one.
  assertDispatchDiskRoom(
    slots.filter(
      (slot) =>
        slot.project === run.project &&
        (!allowed || allowed.has(slot.slot)) &&
        (slot.slot === run.slotId || (slot.enabled && slot.lifecycle !== 'disabled')),
    ),
    run.slotId ?? undefined,
  );
}
