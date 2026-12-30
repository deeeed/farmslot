/**
 * A device no slot configures is addressed by its machine and identity, in the same two fields
 * that name a slot's device: `direct@<machine>` and `<key>=<identity>`. The gateway builds these
 * and checks before each use that still no slot owns the device.
 */
import type { DeviceIdentity } from './device-control.js';
import type { DeviceInventoryPlatform } from './device-inventory.js';

const PREFIX = 'direct@';
/** Never a simulator's name: two can share it, and which one it means changes as they boot. */
const RESOURCE = /^(udid|adb_serial)=(.+)$/s;

export interface DirectDevice {
  machine: string;
  platform: DeviceInventoryPlatform;
  identity: DeviceIdentity;
}

export function directDeviceBinding(
  machine: string,
  { key, value }: DeviceIdentity,
): { slotId: string; resourceId: string } {
  return { slotId: `${PREFIX}${machine}`, resourceId: `${key}=${value}` };
}

/** The machine of a direct binding; undefined when `slotId` names a slot. */
export function directDeviceMachine(slotId: string): string | undefined {
  return slotId.startsWith(PREFIX) ? slotId.slice(PREFIX.length) : undefined;
}

export function parseDirectDevice(
  slotId: string,
  resourceId: string | undefined,
): DirectDevice | null {
  const machine = directDeviceMachine(slotId);
  const [, key, value] = RESOURCE.exec(resourceId ?? '') ?? [];
  if (!machine || !value) return null;
  if (key === 'adb_serial') return { machine, platform: 'android', identity: { key, value } };
  return { machine, platform: 'ios', identity: { key: 'udid', value } };
}
