import {
  type DeviceIdentity,
  type DeviceInventoryEntry,
  directDeviceBinding,
  type FleetDevice,
  type FleetDeviceLease,
  isPhysicalIos,
  type RuntimeCapabilityWindow,
} from '@farmslot/protocol';

import type { SlotDevice } from '../device-control/slot-devices.js';
import { scopedWaitOf } from '../runtime-capabilities/registry/lease-predicates.js';
import { latestHandoff } from '../runtime-capabilities/shared-devices/windows.js';
import type { RuntimeCapabilityStoreSnapshot } from '../runtime-capabilities/store.js';

import { isEmulatorTransport } from './device-inventory.js';

/** ADR-081 §5.1, pure: one record per physical device, whatever number of rows or slots name it. */

const RUNNING = new Set(['Booted', 'device', 'connected']);

type Draft = FleetDevice & { aliases: Set<string> };

/** `simctl` names every simulator twice (name and UDID); the UDID is the device. */
function draftsOf(machine: string, entries: readonly DeviceInventoryEntry[]): Draft[] {
  return entries
    .filter((entry) => entry.key !== 'simulator')
    .map((entry) => ({
      id: `${machine}:${entry.identity}`,
      machine,
      platform: entry.platform,
      canonicalId: entry.identity,
      name: entry.name,
      state: entry.state,
      running: RUNNING.has(entry.state),
      slots: [],
      aliases: new Set([entry.identity]),
    }));
}

function draftFor(drafts: Draft[], device: SlotDevice): Draft {
  const named = [device.identity?.value, device.avd].filter((value) => value !== undefined);
  const exact = named
    .map((value) => drafts.find((draft) => draft.aliases.has(value)))
    .find((draft) => draft !== undefined);
  if (exact) return exact;
  // A title names a simulator the way the node resolves it: the only one, or the only booted one.
  const titled = drafts.filter(
    (draft) => draft.platform === 'ios' && !isPhysicalIos(draft) && named.includes(draft.name),
  );
  const booted = titled.filter((draft) => draft.running);
  if (titled.length === 1) return titled[0]!;
  if (booted.length === 1) return booted[0]!;
  const canonicalId = named[0] ?? device.physicalId;
  const draft: Draft = {
    id: `${device.machine}:${canonicalId}`,
    machine: device.machine,
    platform: device.platform,
    canonicalId,
    name: canonicalId,
    // No tool lists it: unplugged, or configured with a name the machine does not have.
    state: null,
    running: false,
    slots: [],
    aliases: new Set(),
  };
  drafts.push(draft);
  return draft;
}

/** An AVD that runs as a configured serial is that device, not a second one. */
function mergeAvd(drafts: Draft[], draft: Draft, device: SlotDevice): void {
  for (const alias of [device.identity?.value, device.avd]) if (alias) draft.aliases.add(alias);
  if (!device.avd || draft.canonicalId === device.avd) return;
  const twin = drafts.findIndex((other) => other !== draft && other.canonicalId === device.avd);
  if (twin < 0) return;
  draft.slots.push(...drafts[twin]!.slots);
  if (draft.state === null) draft.state = drafts[twin]!.state;
  drafts.splice(twin, 1);
}

export function buildFleetDevices(
  machine: string,
  entries: readonly DeviceInventoryEntry[],
  configured: readonly SlotDevice[],
): Array<{ device: FleetDevice; physicalIds: Set<string> }> {
  const drafts = draftsOf(machine, entries);
  const physicalIds = new Map<Draft, Set<string>>();
  for (const slotDevice of configured) {
    const draft = draftFor(drafts, slotDevice);
    mergeAvd(drafts, draft, slotDevice);
    draft.slots.push({ slotId: slotDevice.slotId, resourceId: slotDevice.resourceId });
    physicalIds.set(draft, (physicalIds.get(draft) ?? new Set()).add(slotDevice.physicalId));
    if (slotDevice.shared) {
      const { sharedId, physicalId, dedicated } = slotDevice.shared;
      draft.shared = { sharedId, physicalId, dedicated: dedicated === true };
    }
  }
  return drafts
    .map((draft) => {
      const { aliases: _aliases, ...device } = draft;
      return { device, physicalIds: physicalIds.get(draft) ?? new Set<string>() };
    })
    .sort(
      (a, b) =>
        a.device.platform.localeCompare(b.device.platform) ||
        a.device.name.localeCompare(b.device.name) ||
        a.device.id.localeCompare(b.device.id),
    );
}

/**
 * Slots whose configuration may mean this device although it does not say which: a simulator
 * title several share, or an AVD without the serial it runs as. Such a device is not unassigned.
 */
function mayNameDevice(slotDevice: SlotDevice, device: FleetDevice): boolean {
  if (slotDevice.platform !== device.platform) return false;
  if (slotDevice.identity) {
    return slotDevice.identity.key === 'simulator' && slotDevice.identity.value === device.name;
  }
  return isEmulatorTransport(device.canonicalId);
}

/** Whether a slot or a lease names this device, or may mean it. */
export const claimsDevice = (claim: SlotDevice, device: FleetDevice): boolean =>
  claim.machine === device.machine &&
  (claim.identity?.value === device.canonicalId || mayNameDevice(claim, device));

/** Whether a run sent to `claim` would reach a listed device. */
export const reachesEntry = (claim: SlotDevice, entry: DeviceInventoryEntry): boolean =>
  draftsOf(claim.machine, [entry]).some((device) => claimsDevice(claim, device));

/** How the node addresses a listed device: an AVD that is off has no address, nor has a phone it cannot drive. */
function directIdentity(device: FleetDevice): DeviceIdentity | undefined {
  if (device.state === null || device.state === 'available' || isPhysicalIos(device)) return;
  return { key: device.platform === 'ios' ? 'udid' : 'adb_serial', value: device.canonicalId };
}

/** The device's own binding when no slot has, or may have, a claim on it. */
export function directBinding(
  device: FleetDevice,
  configured: readonly SlotDevice[],
): FleetDevice['direct'] {
  const identity = directIdentity(device);
  if (!identity || device.slots.length > 0) return undefined;
  if (configured.some((slotDevice) => mayNameDevice(slotDevice, device))) return undefined;
  return directDeviceBinding(device.machine, identity);
}

/** The listed device a direct binding names, and the slots that have or may have a claim on it. */
export function directDeviceOwners(
  target: SlotDevice,
  entries: readonly DeviceInventoryEntry[],
  configured: readonly SlotDevice[],
): { entry: DeviceInventoryEntry; device: FleetDevice; slotIds: string[] } | undefined {
  const device = buildFleetDevices(target.machine, entries, [...configured, target])
    .map((entry) => entry.device)
    .find(({ slots }) => slots.some(({ slotId }) => slotId === target.slotId));
  const entry = entries.find(({ identity }) => identity === device?.canonicalId);
  if (!device || !entry || !directIdentity(device)) return undefined;
  const slotIds = [
    ...device.slots.map(({ slotId }) => slotId),
    ...configured.filter((claim) => mayNameDevice(claim, device)).map(({ slotId }) => slotId),
  ];
  return {
    entry,
    device,
    slotIds: [...new Set(slotIds)].filter((slotId) => slotId !== target.slotId),
  };
}

export interface DeviceReach {
  /** The physical device, the same whatever name each slot's configuration gives it. */
  deviceKey: string;
  /** Slots whose automation can reach it: the asking slot first. */
  slotIds: string[];
}

/**
 * Who has to keep off a device while a person holds it. Slots that borrow the same `$shared`
 * device are not among them: the device window already keeps them out, in their place in line.
 */
export function deviceReach(
  target: SlotDevice,
  entries: readonly DeviceInventoryEntry[],
  configured: readonly SlotDevice[],
): DeviceReach {
  const same = ({ slotId, resourceId }: { slotId: string; resourceId: string }, of: SlotDevice) =>
    slotId === of.slotId && resourceId === of.resourceId;
  const found = buildFleetDevices(target.machine, entries, configured).find(({ device }) =>
    device.slots.some((slot) => same(slot, target)),
  );
  const others = configured.filter(
    (device) =>
      !(target.shared && device.shared) && found?.device.slots.some((slot) => same(slot, device)),
  );
  return {
    deviceKey: found?.device.id ?? target.physicalId,
    slotIds: [...new Set([target.slotId, ...others.map(({ slotId }) => slotId)])],
  };
}

export interface LeaseViewer {
  /** Whether this caller may read who holds the window. */
  owns(window: RuntimeCapabilityWindow): boolean;
  runLabel(runId: string): string | undefined;
}

/** The window, queue and quarantine of one shared device, as this caller may read them. */
export function sharedLeaseView(
  snapshot: RuntimeCapabilityStoreSnapshot,
  physicalId: string,
  viewer: LeaseViewer,
): FleetDeviceLease | undefined {
  const handoff = latestHandoff(snapshot, physicalId);
  const quarantined = handoff?.state === 'quarantined';
  const windows = (snapshot.windows ?? []).filter((window) => window.physicalId === physicalId);
  const window = quarantined
    ? windows.find((candidate) => [handoff.toWindowId, handoff.fromWindowId].includes(candidate.id))
    : windows.find((candidate) => !['closed', 'quarantined'].includes(candidate.state));
  const waiters = snapshot.leases.filter(
    (lease) => scopedWaitOf(lease)?.claimId === physicalId,
  ).length;
  if (!window && !quarantined) return undefined;
  const mine = window ? viewer.owns(window) : false;
  const runId = window?.owner.runId ?? '';
  return {
    state: quarantined || !window || window.state === 'closed' ? 'quarantined' : window.state,
    since: (quarantined ? handoff.quarantine?.at : window?.openedAt) ?? handoff?.updatedAt ?? '',
    holder:
      window && mine
        ? {
            label: viewer.runLabel(runId) ?? `run:${runId.slice(0, 8)}`,
            runId,
            slotId: window.slotId,
          }
        : { redacted: true, label: 'another principal' },
    waiters,
    ...(quarantined
      ? {
          quarantineReason: mine
            ? (handoff.quarantine?.reason ?? 'its cleanup did not finish')
            : 'its cleanup after another principal did not finish',
        }
      : {}),
  };
}
