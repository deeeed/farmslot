import {
  isRuntimeCapabilityTargetValue,
  SHARED_DEVICE_IDENTITY_KEYS,
  type SharedDeviceClass,
  type SharedDeviceIdentityKey,
  sharedDevicePhysicalId,
  SharedDeviceRefusal,
  type SharedResourceConfig,
  type SlotSharedDevice,
} from '@farmslot/protocol';

import type { RawPoolJson, RawPoolSlot } from './pool-types.js';

/**
 * ADR-080 B2: `shared_resources` + `$shared`, normalized BEFORE flattening.
 *
 * A slot resource `{ "$shared": "ios-sim-1" }` is rewritten to the shared
 * entry's identity fields under today's names, so existing hook templates keep
 * working. `meta` and `isolation` never reach the hook namespace.
 */

export const SHARED_REFERENCE_KEY = '$shared';

interface ResolvedShared {
  config: SharedResourceConfig;
  deviceClass: SharedDeviceClass;
  physicalId: string;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function deviceClassOf(meta: SharedResourceConfig['meta']): SharedDeviceClass | null {
  if (meta.platform === 'ios' && meta.kind === 'simulator') return 'ios-simulator';
  if (meta.platform === 'android' && meta.kind === 'device') return 'android-serial';
  if (meta.platform === 'android' && meta.kind === 'emulator') return 'android-avd';
  // Physical iPhones need the pinned probe app of Part B V2.
  return null;
}

function primaryIdentity(
  id: string,
  deviceClass: SharedDeviceClass,
  identity: SharedResourceConfig['identity'],
): string {
  if (deviceClass === 'ios-simulator') {
    if (identity.udid && identity.simulator && identity.udid !== identity.simulator) {
      throw new Error(`shared resource '${id}' names two simulators (udid and simulator differ)`);
    }
    const value = identity.udid ?? identity.simulator;
    if (value) return value;
  }
  // The host adapter reaches every Android device, emulators included, through
  // adb, so the serial it uses is the identity. An AVD name is only an alias.
  if (deviceClass !== 'ios-simulator' && identity.adb_serial) return identity.adb_serial;
  if (deviceClass === 'android-avd') {
    throw new Error(`shared resource '${id}' (android-avd) needs adb_serial, the target adb uses`);
  }
  throw new Error(`shared resource '${id}' has no identity for class ${deviceClass}`);
}

function parseIdentity(id: string, raw: unknown): SharedResourceConfig['identity'] {
  const identity = record(raw);
  if (!identity) throw new Error(`shared resource '${id}' needs an identity object`);
  const parsed: SharedResourceConfig['identity'] = {};
  for (const [key, value] of Object.entries(identity)) {
    if (!SHARED_DEVICE_IDENTITY_KEYS.includes(key as SharedDeviceIdentityKey)) {
      throw new Error(`shared resource '${id}' identity key '${key}' is not a device identity`);
    }
    if (!isRuntimeCapabilityTargetValue(value)) {
      throw new Error(`shared resource '${id}' identity '${key}' is not a valid device identity`);
    }
    parsed[key as SharedDeviceIdentityKey] = value;
  }
  return parsed;
}

/** One `shared_resources` entry; the dedicated floor is a load gate, not a warning. */
export function parseSharedResource(machine: string, id: string, raw: unknown): ResolvedShared {
  const entry = record(raw);
  const meta = record(entry?.meta);
  if (!entry || !meta) throw new Error(`shared resource '${id}' needs identity and meta`);
  if (meta.dedicated !== true) {
    throw new SharedDeviceRefusal(
      'dedicated-device-required',
      `shared resource '${id}' must declare meta.dedicated: true (personal devices are not shareable in this release)`,
    );
  }
  const config: SharedResourceConfig = {
    identity: parseIdentity(id, entry.identity),
    meta: {
      kind: meta.kind as SharedResourceConfig['meta']['kind'],
      platform: meta.platform as SharedResourceConfig['meta']['platform'],
      dedicated: true,
    },
    isolation: typeof entry.isolation === 'string' ? entry.isolation : '',
  };
  if (!config.isolation) {
    throw new SharedDeviceRefusal(
      'invalid-isolation-policy',
      `shared resource '${id}' must name an isolation policy`,
    );
  }
  const deviceClass = deviceClassOf(config.meta);
  if (!deviceClass) {
    throw new SharedDeviceRefusal(
      'unsupported-resource-class',
      `shared resource '${id}' (${String(meta.platform)} ${String(meta.kind)}) has no isolation floor`,
    );
  }
  const physicalId = sharedDevicePhysicalId(
    machine,
    // One adb target is one device, whether declared as a phone or an emulator.
    deviceClass === 'android-avd' ? 'android-serial' : deviceClass,
    primaryIdentity(id, deviceClass, config.identity),
  );
  return { config, deviceClass, physicalId };
}

function inlineIdentities(machine: string, instance: Record<string, unknown>): string[] {
  const ids: string[] = [];
  const sim = instance.udid ?? instance.simulator;
  if (typeof sim === 'string') ids.push(sharedDevicePhysicalId(machine, 'ios-simulator', sim));
  if (typeof instance.adb_serial === 'string') {
    ids.push(sharedDevicePhysicalId(machine, 'android-serial', instance.adb_serial));
  }
  if (typeof instance.avd === 'string') {
    ids.push(sharedDevicePhysicalId(machine, 'android-avd', instance.avd));
  }
  return ids;
}

function portValues(slot: RawPoolSlot): Map<string, string> {
  const ports = new Map<string, string>();
  for (const [resourceId, instance] of Object.entries(slot.resources ?? {})) {
    for (const [field, value] of Object.entries(instance)) {
      if (field.endsWith('port')) ports.set(`${resourceId}.${field}`, String(value));
    }
  }
  return ports;
}

function assertDistinctPorts(sharedId: string, slots: RawPoolSlot[]): void {
  const seen = new Map<string, string>();
  for (const slot of slots) {
    for (const [field, value] of portValues(slot)) {
      const previous = seen.get(value);
      if (previous) {
        throw new SharedDeviceRefusal(
          'shared-port-collision',
          `slots sharing '${sharedId}' reuse port ${value} (${previous} and ${slot.id}.${field})`,
        );
      }
      seen.set(value, `${slot.id}.${field}`);
    }
  }
}

function sharedReference(instance: Record<string, unknown>): string | undefined {
  const value = instance[SHARED_REFERENCE_KEY];
  return value === undefined ? undefined : String(value);
}

/** Pool-wide checks: identities, references, platforms and ports. */
export function validatePoolSharedResources(pool: RawPoolJson): Map<string, ResolvedShared> {
  const resolved = new Map<string, ResolvedShared>();
  const byPhysical = new Map<string, string>();
  for (const [id, raw] of Object.entries(pool.shared_resources ?? {})) {
    const entry = parseSharedResource(pool.machine, id, raw);
    for (const identity of inlineIdentities(pool.machine, entry.config.identity)) {
      const previous = byPhysical.get(identity);
      if (previous) {
        throw new SharedDeviceRefusal(
          'shared-identity-duplicate',
          `shared resources '${previous}' and '${id}' name the same device ${identity}`,
        );
      }
      byPhysical.set(identity, id);
    }
    resolved.set(id, entry);
  }
  const borrowers = new Map<string, RawPoolSlot[]>();
  for (const slot of pool.slots ?? []) {
    for (const [resourceId, instance] of Object.entries(slot.resources ?? {})) {
      const sharedId = sharedReference(instance);
      if (sharedId === undefined) {
        const inline = inlineIdentities(pool.machine, instance).find((id) => byPhysical.has(id));
        if (inline) {
          throw new SharedDeviceRefusal(
            'shared-identity-duplicate',
            `${slot.id}.${resourceId} names ${inline} inline; reference it with $shared instead`,
          );
        }
        continue;
      }
      const entry = resolved.get(sharedId);
      if (!entry)
        throw new Error(
          `${slot.id}.${resourceId} references unknown shared resource '${sharedId}'`,
        );
      if (inlineIdentities(pool.machine, instance).length > 0) {
        throw new SharedDeviceRefusal(
          'shared-identity-duplicate',
          `${slot.id}.${resourceId} mixes $shared with an inline device identity`,
        );
      }
      const platform = slot.platform || pool.platform;
      if (platform && platform !== entry.config.meta.platform) {
        throw new SharedDeviceRefusal(
          'shared-platform-mismatch',
          `${slot.id} (${platform}) cannot borrow ${entry.config.meta.platform} device '${sharedId}'`,
        );
      }
      borrowers.set(sharedId, [...(borrowers.get(sharedId) ?? []), slot]);
    }
  }
  for (const [sharedId, slots] of borrowers) assertDistinctPorts(sharedId, slots);
  return resolved;
}

function slotUsesShared(slot: RawPoolSlot): boolean {
  return Object.values(slot.resources ?? {}).some((instance) => SHARED_REFERENCE_KEY in instance);
}

/**
 * Rewrite one slot's `$shared` references into identity fields. A slot that
 * does not reference a shared device passes through untouched, so resolving it
 * alone never trips on a broken entry. Machine-wide listings (`loadMachineSlots`)
 * normalize every slot and fail closed for the whole machine.
 */
export function normalizeSlotSharedResources(
  pool: RawPoolJson,
  slot: RawPoolSlot,
): { slot: RawPoolSlot; sharedDevices: SlotSharedDevice[] } {
  if (!slotUsesShared(slot)) return { slot, sharedDevices: [] };
  const resolved = validatePoolSharedResources(pool);
  const resources: NonNullable<RawPoolSlot['resources']> = {};
  const sharedDevices: SlotSharedDevice[] = [];
  for (const [resourceId, instance] of Object.entries(slot.resources ?? {})) {
    const sharedId = sharedReference(instance);
    if (sharedId === undefined) {
      resources[resourceId] = instance;
      continue;
    }
    const entry = resolved.get(sharedId)!;
    const rest = Object.fromEntries(
      Object.entries(instance).filter(([field]) => field !== SHARED_REFERENCE_KEY),
    );
    resources[resourceId] = { ...rest, ...entry.config.identity };
    sharedDevices.push({
      resourceId,
      sharedId,
      deviceClass: entry.deviceClass,
      physicalId: entry.physicalId,
      identity: { ...entry.config.identity },
      isolation: entry.config.isolation,
      dedicated: entry.config.meta.dedicated,
    });
  }
  if (sharedDevices.length > 1) {
    // One shared device per window; a slot naming two would need a
    // multi-device window, which this release does not grant.
    throw new Error(`${slot.id} references ${sharedDevices.length} shared devices; at most one`);
  }
  return { slot: { ...slot, resources }, sharedDevices };
}
