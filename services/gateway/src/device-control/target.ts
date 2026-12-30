import {
  type CanonicalDeviceTarget,
  canonicalPrincipalGeneration,
  DeviceControlRefusal,
  ISOLATION_BINDING_FIELDS,
  type IsolationLeg,
  type Principal,
  type RuntimeCapabilityWindow,
  SharedDeviceRefusal,
} from '@farmslot/protocol';

import { resolveSlot } from '../core/index.js';
import { assertDirectDevice } from '../fleet/device-fleet-inventory.js';
import { type ConnectedNode, getNode } from '../fleet/machine-registry.js';
import { getRuntimeCapabilityRegistry } from '../runtime-capabilities/registry-handle.js';
import {
  authorizeSharedDeviceMutation,
  exportSharedDeviceControlBinding,
  type PrincipalGenerationLookup,
} from '../runtime-capabilities/shared-devices/authority.js';
import { currentSlotEpoch } from '../runtime-capabilities/shared-devices/gateway-guard.js';
import { latestHandoff, openWindows } from '../runtime-capabilities/shared-devices/windows.js';
import type { RuntimeCapabilityStoreSnapshot } from '../runtime-capabilities/store.js';

import {
  type AddressedDevice,
  directSlotDevice,
  type SlotDevice,
  slotDevices,
} from './slot-devices.js';

/** Who asks. `currentGeneration` answers from the live credential store. */
export interface TargetCaller {
  principal: Principal;
  currentGeneration: PrincipalGenerationLookup;
}

/** A receipt counts only under the exact binding its leg was admitted with, with every check passed. */
function provesIsolation(leg: IsolationLeg | undefined, window: RuntimeCapabilityWindow): boolean {
  const receipt = leg?.receipt;
  if (!leg || !receipt || leg.binding.leg !== 'incoming') return false;
  const checks = Object.values(receipt.checks);
  return (
    leg.binding.windowId === window.id &&
    leg.binding.physicalId === window.physicalId &&
    ISOLATION_BINDING_FIELDS.every((field) => receipt[field] === leg.binding[field]) &&
    checks.length > 0 &&
    checks.every((check) => check === 'pass')
  );
}

/**
 * ADR-081 §4.1 for a `$shared` device: the slot's own `ready` window, admitted with an incoming
 * isolation receipt, at the device's latest handoff epoch, under a live principal generation.
 * Pure over one committed snapshot, so input can re-check it for every packet.
 */
export function bindSharedWindow(
  snapshot: RuntimeCapabilityStoreSnapshot,
  device: SlotDevice,
  slotEpoch: number,
  caller: TargetCaller,
): RuntimeCapabilityWindow {
  const { shared, physicalId, slotId } = device;
  if (shared?.dedicated !== true) {
    throw new DeviceControlRefusal(
      'NON_DEDICATED_CONTROL_REFUSED',
      `${shared?.sharedId ?? physicalId} is not marked dedicated: true.`,
    );
  }
  const handoff = latestHandoff(snapshot, physicalId);
  if (handoff?.state === 'quarantined') {
    throw new DeviceControlRefusal('DEVICE_QUARANTINED', `${shared.sharedId} must be cleaned.`);
  }
  const window = openWindows(snapshot).find(
    (open) => open.physicalId === physicalId && open.slotId === slotId,
  );
  if (window?.state !== 'ready') {
    throw new DeviceControlRefusal(
      'CONTROL_WINDOW_REQUIRED',
      `${slotId} has no ready window on ${shared.sharedId}.`,
    );
  }
  if (
    window.slotEpoch !== slotEpoch ||
    handoff?.state !== 'ready' ||
    handoff.toWindowId !== window.id ||
    handoff.epoch !== window.handoffEpoch
  ) {
    throw new DeviceControlRefusal(
      'STALE_CONTROL_EPOCH',
      `${slotId} or ${shared.sharedId} was handed over since the window opened.`,
    );
  }
  if (!provesIsolation(handoff.incoming, window)) {
    throw new DeviceControlRefusal(
      'CONTROL_WINDOW_REQUIRED',
      `the window on ${shared.sharedId} has no accepted incoming isolation receipt.`,
    );
  }
  try {
    exportSharedDeviceControlBinding(window, caller.currentGeneration);
    authorizeSharedDeviceMutation(
      window,
      { kind: 'principal', principal: caller.principal },
      caller.currentGeneration,
    );
  } catch (error) {
    if (!(error instanceof SharedDeviceRefusal)) throw error;
    throw new DeviceControlRefusal('CONTROL_AUTHORITY_REFUSED', error.message);
  }
  return window;
}

export interface ResolvedDeviceTarget {
  target: CanonicalDeviceTarget;
  device: AddressedDevice;
  window?: RuntimeCapabilityWindow;
  node: ConnectedNode;
}

async function configuredDevice(slotId: string, resourceId: string) {
  const device = slotDevices(await resolveSlot(slotId)).find(
    (candidate) => candidate.resourceId === resourceId,
  );
  if (!device?.identity) {
    throw new DeviceControlRefusal(
      'INPUT_UNAVAILABLE',
      `${slotId} configures no addressable device as ${resourceId}.`,
    );
  }
  return { ...device, identity: device.identity };
}

function connectedNode(machine: string): ConnectedNode {
  const node = getNode(machine);
  if (node) return node;
  throw new DeviceControlRefusal('INPUT_UNAVAILABLE', `the node on ${machine} is not connected.`);
}

/** ADR-081 §4.1 for a device no slot owns: there is no window, epoch or run to bind to. */
async function resolveDirectTarget(
  device: AddressedDevice,
  { principal }: TargetCaller,
): Promise<ResolvedDeviceTarget> {
  await assertDirectDevice(device);
  const { machine, platform, physicalId, identity, slotId, resourceId } = device;
  return {
    target: {
      machine,
      platform,
      physicalId,
      deviceIdentity: identity,
      slotId,
      slotEpoch: 0,
      resourceId,
      shared: false,
      handoffEpoch: 0,
      authority: {
        principalId: principal.id,
        principalGeneration: canonicalPrincipalGeneration(principal.generation),
      },
    },
    device,
    node: connectedNode(machine),
  };
}

/** The one place a control session's device, window and node are decided. */
export async function resolveDeviceTarget(
  slotId: string,
  resourceId: string,
  caller: TargetCaller,
): Promise<ResolvedDeviceTarget> {
  const direct = directSlotDevice({ slotId, resourceId });
  if (direct) return resolveDirectTarget(direct, caller);
  const device = await configuredDevice(slotId, resourceId);
  const slotEpoch = await currentSlotEpoch(slotId);
  const window = device.shared
    ? bindSharedWindow(await getRuntimeCapabilityRegistry().snapshot(), device, slotEpoch, caller)
    : undefined;
  const target: CanonicalDeviceTarget = {
    machine: device.machine,
    platform: device.platform,
    physicalId: device.physicalId,
    deviceIdentity: device.identity,
    slotId,
    slotEpoch,
    resourceId,
    shared: Boolean(window),
    ...(window ? { windowId: window.id } : {}),
    handoffEpoch: window?.handoffEpoch ?? 0,
    authority:
      window?.authority.kind === 'principal'
        ? {
            principalId: window.authority.principalId,
            principalGeneration: canonicalPrincipalGeneration(window.authority.principalGeneration),
          }
        : {
            principalId: caller.principal.id,
            principalGeneration: canonicalPrincipalGeneration(caller.principal.generation),
          },
  };
  return { target, device, ...(window ? { window } : {}), node: connectedNode(device.machine) };
}
