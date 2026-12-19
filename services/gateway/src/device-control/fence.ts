import { DeviceControlRefusal } from '@farmslot/protocol';

/**
 * ADR-081 §4.4 step 1: while a person takes or holds a device, nothing automated may reach it.
 * Kept free of imports so every dispatch path can ask without an import cycle. In memory only:
 * a restarted gateway has no control session, so it has no fence either.
 */
export interface DeviceFence {
  controlId: string;
  /** The physical device, whatever each slot's configuration calls it. */
  deviceKey: string;
  /** Every slot whose automation can reach it. */
  slotIds: readonly string[];
}

const fences = new Map<string, DeviceFence>();

/** Claim the fence before the first await, so two take-overs can never both pass. */
export function raiseDeviceFence(fence: DeviceFence): void {
  for (const other of fences.values()) {
    if (
      other.deviceKey === fence.deviceKey ||
      other.slotIds.some((slotId) => fence.slotIds.includes(slotId))
    ) {
      throw new DeviceControlRefusal(
        'DEVICE_FENCED_FOR_HUMAN',
        'another control session holds this device.',
      );
    }
  }
  fences.set(fence.controlId, fence);
}

export function liftDeviceFence(controlId: string): void {
  fences.delete(controlId);
}

export function slotFenceRefusal(slotId: string): string | null {
  for (const fence of fences.values()) {
    if (fence.slotIds.includes(slotId)) {
      return `DEVICE_FENCED_FOR_HUMAN: a person controls the device of ${slotId}; release it first.`;
    }
  }
  return null;
}

export function assertSlotNotFenced(slotId: string): void {
  if (slotFenceRefusal(slotId)) {
    throw new DeviceControlRefusal(
      'DEVICE_FENCED_FOR_HUMAN',
      `a person controls the device of ${slotId}; release it first.`,
    );
  }
}
