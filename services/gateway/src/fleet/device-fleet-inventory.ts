import {
  DeviceControlRefusal,
  type DeviceInventoryFleetParams,
  type DeviceInventoryFleetResult,
  type DeviceInventorySource,
  type DeviceInventoryTool,
  type FleetDevice,
  type FleetDeviceMachine,
  type Principal,
  type RuntimeCapabilityWindow,
  taskTitleText,
} from '@farmslot/protocol';

import { resolveSlot } from '../core/index.js';
import { GatewayMethodError } from '../core/method-error.js';
import { controlOfDevice } from '../device-control/control-sessions.js';
import { type SlotDevice, slotDevices } from '../device-control/slot-devices.js';
import { getCachedRunWithArchived, getRun } from '../runs/store.js';
import { getRuntimeCapabilityRegistry } from '../runtime-capabilities/registry-handle.js';
import type { RuntimeCapabilityStoreSnapshot } from '../runtime-capabilities/store.js';
import { resolveWorkbenchPrincipalScope } from '../workbench/principal-scope.js';

import {
  buildFleetDevices,
  type DeviceReach,
  deviceReach,
  type LeaseViewer,
  sharedLeaseView,
} from './device-fleet-model.js';
import { isEmulatorTransport, readDeviceInventory } from './device-inventory.js';
import { getNode } from './machine-registry.js';
import { loadFleetStatus } from './state.js';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface MachineDevices {
  machine: FleetDeviceMachine;
  devices: ReturnType<typeof buildFleetDevices>;
}

async function configuredDevices(slotIds: readonly string[]) {
  const devices: SlotDevice[] = [];
  const problems: string[] = [];
  for (const slotId of slotIds) {
    try {
      devices.push(...slotDevices(await resolveSlot(slotId)));
    } catch (error) {
      // One broken pool entry hides its own slot's devices, and says so, not the whole machine.
      problems.push(`${slotId}: ${errorText(error)}`);
    }
  }
  return { devices, problems };
}

const NEEDS_TOOL: Record<DeviceInventoryTool, (device: SlotDevice) => boolean> = {
  simctl: ({ platform }) => platform === 'ios',
  adb: ({ platform }) => platform === 'android',
  emulator: ({ platform, avd, identity }) =>
    platform === 'android' && Boolean(avd || (identity && isEmulatorTransport(identity.value))),
};

/** A tool nobody installed is a problem only on a machine whose slots configure a device for it. */
function machineSources(
  sources: readonly DeviceInventorySource[],
  configured: readonly SlotDevice[],
): DeviceInventorySource[] {
  return sources.flatMap((source) => {
    if (source.ok || !source.notInstalled) return [source];
    if (!configured.some(NEEDS_TOOL[source.tool])) return [];
    return [{ ...source, detail: `${source.tool} is not installed on this host` }];
  });
}

/** The tools answer for the host, so one slot's checkout is enough to ask them. */
export async function readMachine(
  machine: string,
  slotIds: readonly string[],
  refresh: boolean,
): Promise<MachineDevices> {
  const { devices: configured, problems } = await configuredDevices(slotIds);
  const online = Boolean(getNode(machine));
  try {
    const inventory = await readDeviceInventory(slotIds[0]!, { refresh });
    return {
      machine: {
        machine,
        online,
        collectedAt: inventory.collectedAt,
        sources: machineSources(inventory.sources, configured),
        ...(problems.length ? { detail: problems.join('; ') } : {}),
      },
      devices: buildFleetDevices(machine, inventory.devices, configured),
    };
  } catch (error) {
    // Its configured devices still show, without a state: the machine is what cannot be read.
    return {
      machine: {
        machine,
        online,
        collectedAt: null,
        sources: [],
        detail: [errorText(error), ...problems].join('; '),
      },
      devices: buildFleetDevices(machine, [], configured),
    };
  }
}

const PLATFORM_TOOL = { ios: 'simctl', android: 'adb' } as const;

/**
 * The physical device behind a slot's configured name, and every slot that can reach it, read
 * from the machine now. Refuses when the machine cannot say: an alias would slip past the fence.
 */
export async function readDeviceReach(target: SlotDevice): Promise<DeviceReach> {
  const { slots } = await loadFleetStatus(false, false);
  const slotIds = slots.filter((s) => s.machine === target.machine).map(({ slot }) => slot);
  const [{ devices: configured }, inventory] = await Promise.all([
    configuredDevices(slotIds),
    readDeviceInventory(target.slotId, { refresh: true }),
  ]);
  const source = inventory.sources.find(({ tool }) => tool === PLATFORM_TOOL[target.platform]);
  if (!source?.ok) {
    throw new DeviceControlRefusal(
      'INPUT_UNAVAILABLE',
      `${target.machine} cannot list its devices: ${source?.detail ?? 'no answer'}.`,
    );
  }
  return deviceReach(target, inventory.devices, configured);
}

function leaseViewer(owned: ReadonlySet<string> | undefined): LeaseViewer {
  const recorded = (runId: string) => getRun(runId) ?? getCachedRunWithArchived(runId);
  return {
    owns: (window: RuntimeCapabilityWindow) => {
      if (!owned) return true;
      const run = recorded(window.owner.runId);
      const owner =
        window.authority.kind === 'principal'
          ? window.authority.principalId
          : (run?.createdByPrincipalId ?? run?.nativeOwnerPrincipalId);
      // An owner nobody recorded is not this caller's: it stays a label.
      return owner !== undefined && owned.has(owner);
    },
    runLabel: (runId) => {
      const run = recorded(runId);
      if (!run) return undefined;
      return (run.summary ? taskTitleText(run.summary) : '') || run.ticketOrPr || undefined;
    },
  };
}

function withLiveState(
  { device, physicalIds }: MachineDevices['devices'][number],
  snapshot: RuntimeCapabilityStoreSnapshot,
  viewer: LeaseViewer,
  principal: Principal | undefined,
  owned: ReadonlySet<string> | undefined,
): FleetDevice {
  const lease = device.shared && sharedLeaseView(snapshot, device.shared.physicalId, viewer);
  const control = [...physicalIds].map(controlOfDevice).find((held) => held !== undefined);
  const holder = control?.caller.principal;
  return {
    ...device,
    ...(lease ? { lease } : {}),
    ...(control && holder
      ? {
          control: {
            label:
              !owned || owned.has(holder.id) ? holder.subject.displayName : 'another principal',
            mine: holder.id === principal?.id,
            takenAt: control.session.takenAt,
          },
        }
      : {}),
  };
}

/** Every machine's devices once, joined with who holds them. Foreign holders are only a label. */
export async function deviceInventoryFleet(
  params: DeviceInventoryFleetParams | undefined,
  principal: Principal | undefined,
): Promise<DeviceInventoryFleetResult> {
  const { machine: only, refresh } = params ?? {};
  if (
    (only !== undefined && typeof only !== 'string') ||
    (refresh !== undefined && typeof refresh !== 'boolean')
  ) {
    throw new GatewayMethodError('INVALID_PARAMS', 'machine is a name and refresh a boolean');
  }
  const fleet = await loadFleetStatus(false, false);
  const slotsByMachine = new Map<string, string[]>();
  for (const slot of fleet.slots) {
    if (only !== undefined && slot.machine !== only) continue;
    slotsByMachine.set(slot.machine, [...(slotsByMachine.get(slot.machine) ?? []), slot.slot]);
  }
  const machines = await Promise.all(
    [...slotsByMachine]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([machine, slotIds]) => readMachine(machine, slotIds, refresh === true)),
  );
  const { ownedPrincipalIds } = resolveWorkbenchPrincipalScope(principal);
  const snapshot = await getRuntimeCapabilityRegistry().snapshot();
  const viewer = leaseViewer(ownedPrincipalIds);
  return {
    devices: machines.flatMap(({ devices }) =>
      devices.map((entry) => withLiveState(entry, snapshot, viewer, principal, ownedPrincipalIds)),
    ),
    machines: machines.map(({ machine }) => machine),
    generatedAt: new Date().toISOString(),
  };
}
