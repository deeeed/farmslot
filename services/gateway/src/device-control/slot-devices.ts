import {
  type DeviceIdentity,
  type DeviceInventoryPlatform,
  parseDirectDevice,
  sharedDevicePhysicalId,
  type SlotSharedDevice,
} from '@farmslot/protocol';
import type { ResolvedSlot } from '@farmslot/slot-config';

/** One phone or simulator a slot's pool entry names, shared or private. */
export interface SlotDevice {
  slotId: string;
  machine: string;
  resourceId: string;
  platform: DeviceInventoryPlatform;
  /** The arbitration key: `device:<machine>:<class>:<identity>`. */
  physicalId: string;
  /** Absent for an entry that names only an AVD, which no tool can address until it runs. */
  identity?: DeviceIdentity;
  avd?: string;
  shared?: SlotSharedDevice;
}

export type AddressedDevice = SlotDevice & { identity: DeviceIdentity };

const PHYSICAL_CLASS = { ios: 'ios-simulator', android: 'android-serial' } as const;

/** The device a direct binding names, in the shape of a slot's; undefined for a slot's own. */
export function directSlotDevice(binding: {
  slotId: string;
  resourceId?: string;
}): AddressedDevice | undefined {
  const { slotId, resourceId = '' } = binding;
  const direct = parseDirectDevice(slotId, resourceId);
  if (!direct) return undefined;
  const { machine, platform, identity } = direct;
  const physicalId = sharedDevicePhysicalId(machine, PHYSICAL_CLASS[platform], identity.value);
  return { slotId, machine, resourceId, platform, physicalId, identity };
}

const textField = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

/** The devices the parameters of a capability lease name: one for each platform at most. */
export function leaseDevices(
  base: Pick<SlotDevice, 'slotId' | 'machine' | 'resourceId'>,
  { udid, simulator, adb_serial, avd }: Record<string, unknown>,
): SlotDevice[] {
  return [
    { udid, simulator },
    { adb_serial, avd },
  ].flatMap((fields) => namedDevice(base, fields) ?? []);
}

/** The device a slot's resource names. */
function namedDevice(
  base: Pick<SlotDevice, 'slotId' | 'machine' | 'resourceId' | 'shared'>,
  fields: Record<string, unknown>,
): SlotDevice | undefined {
  const { machine, shared } = base;
  const udid = textField(fields.udid);
  const serial = textField(fields.adb_serial);
  const avd = textField(fields.avd);
  const ios = udid ?? textField(fields.simulator);
  if (ios) {
    return {
      ...base,
      platform: 'ios',
      physicalId: shared?.physicalId ?? sharedDevicePhysicalId(machine, 'ios-simulator', ios),
      identity: { key: udid ? 'udid' : 'simulator', value: ios },
    };
  }
  if (!serial && !avd) return undefined;
  return {
    ...base,
    platform: 'android',
    physicalId:
      shared?.physicalId ??
      sharedDevicePhysicalId(
        machine,
        serial ? 'android-serial' : 'android-avd',
        serial ?? avd ?? '',
      ),
    ...(serial ? { identity: { key: 'adb_serial', value: serial } } : {}),
    ...(avd ? { avd } : {}),
  };
}

/** Pure read of a resolved slot: never a window title, never a default device. */
export function slotDevices(resolved: ResolvedSlot): SlotDevice[] {
  const slotId = resolved.slot.id;
  const { machine } = resolved.pool;
  return Object.entries(resolved.slot.resources ?? {}).flatMap(([resourceId, instance]) => {
    const shared = resolved.sharedDevices.find((device) => device.resourceId === resourceId);
    const base = { slotId, machine, resourceId, ...(shared ? { shared } : {}) };
    return namedDevice(base, instance) ?? [];
  });
}
