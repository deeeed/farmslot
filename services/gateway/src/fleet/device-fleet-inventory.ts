import {
  DeviceControlRefusal,
  type DeviceInventoryFleetParams,
  type DeviceInventoryFleetResult,
  type DeviceInventorySource,
  type DeviceInventoryTool,
  directDeviceMachine,
  type FleetDevice,
  type FleetDeviceHolder,
  type FleetDeviceMachine,
  isPhysicalIos,
  type Principal,
  type Run,
  type RuntimeCapabilityWindow,
  taskTitleText,
} from '@farmslot/protocol';

import { resolveSlot } from '../core/index.js';
import { GatewayMethodError } from '../core/method-error.js';
import { controlOfDevice } from '../device-control/control-sessions.js';
import { slotAutomation } from '../device-control/slot-automation.js';
import {
  type AddressedDevice,
  directSlotDevice,
  type SlotDevice,
  slotDevices,
} from '../device-control/slot-devices.js';
import { getCachedRunWithArchived, getRun } from '../runs/store.js';
import { getRuntimeCapabilityRegistry } from '../runtime-capabilities/registry-handle.js';
import type { RuntimeCapabilityStoreSnapshot } from '../runtime-capabilities/store.js';
import { resolveWorkbenchPrincipalScope } from '../workbench/principal-scope.js';

import {
  buildFleetDevices,
  type DeviceReach,
  deviceReach,
  directBinding,
  directDeviceOwners,
  type LeaseViewer,
  sharedLeaseView,
} from './device-fleet-model.js';
import { isEmulatorTransport, readDeviceInventory } from './device-inventory.js';
import { readMachinePoolSnapshot } from './machine-pool-snapshot.js';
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
  devicectl: ({ platform, identity }) =>
    platform === 'ios' && isPhysicalIos({ platform, canonicalId: identity?.value ?? '' }),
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
  const unlisted = await configuredDevices(
    poolSlotIds(machine).filter((slotId) => !slotIds.includes(slotId)),
  );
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
      devices: buildFleetDevices(machine, inventory.devices, configured).map((entry) => {
        // A slot that could not be read may be the one that owns it.
        const direct =
          problems.length || unlisted.problems.length
            ? undefined
            : directBinding(entry.device, [...configured, ...unlisted.devices]);
        return direct ? { ...entry, device: { ...entry.device, direct } } : entry;
      }),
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
  if (directDeviceMachine(target.slotId) === undefined) {
    const { inventory, configured } = await readTargetMachine(target, true);
    return deviceReach(target, inventory.devices, configured);
  }
  const { device, slotIds } = await readDirectDeviceOwners(target, true);
  assertUnassigned(target, slotIds);
  return { deviceKey: device.id, slotIds: [] };
}

function assertUnassigned({ physicalId }: SlotDevice, slotIds: readonly string[]): void {
  if (slotIds.length === 0) return;
  throw new DeviceControlRefusal(
    'STALE_CONTROL_EPOCH',
    `${physicalId} belongs to ${slotIds.join(', ')}; open it through that slot.`,
  );
}

/** Refuses a direct target that is not listed, or that a slot has or may have a claim on. */
export async function assertDirectDevice(target: AddressedDevice): Promise<void> {
  assertUnassigned(target, (await readDirectDeviceOwners(target, false)).slotIds);
}

/** Slot configuration is read now; the machine's device list may be the cached one. */
export async function readDirectDeviceOwners(target: SlotDevice, refresh: boolean) {
  const read = async (fresh: boolean) => {
    const { inventory, configured, problems } = await readTargetMachine(target, fresh);
    if (problems.length) {
      throw new DeviceControlRefusal(
        'INPUT_UNAVAILABLE',
        `a slot on ${target.machine} could not be read, so nobody can tell whether the device is free: ${problems.join('; ')}`,
      );
    }
    return {
      cached: inventory.cached,
      found: directDeviceOwners(target, inventory.devices, configured),
    };
  };
  let { cached, found } = await read(refresh);
  // It may have been plugged in or created since.
  if (!found && cached) ({ found } = await read(true));
  if (found) return found;
  throw new DeviceControlRefusal(
    'INPUT_UNAVAILABLE',
    `${target.machine} lists no device ${target.identity?.value ?? target.physicalId} that can be controlled.`,
  );
}

/** Every slot the pools give a machine: one without a status row yet still owns its devices. */
function poolSlotIds(machine: string): string[] {
  const entries = readMachinePoolSnapshot().entriesByMachine.get(machine) ?? [];
  return entries.flatMap(({ pool }) => (pool.slots ?? []).map(({ id }) => id));
}

async function readTargetMachine(target: SlotDevice, refresh: boolean) {
  const { slots } = await loadFleetStatus(false, false);
  const direct = directDeviceMachine(target.slotId) !== undefined;
  const slotIds = direct
    ? poolSlotIds(target.machine)
    : slots.filter((s) => s.machine === target.machine).map(({ slot }) => slot);
  // The tools answer for the host, so any of its slots can ask about a device no slot has.
  const asking = direct ? slotIds[0] : target.slotId;
  if (!asking) {
    throw new DeviceControlRefusal('INPUT_UNAVAILABLE', `${target.machine} has no slots.`);
  }
  const [{ devices: configured, problems }, inventory] = await Promise.all([
    configuredDevices(slotIds),
    readDeviceInventory(asking, { refresh }),
  ]);
  const source = inventory.sources.find(({ tool }) => tool === PLATFORM_TOOL[target.platform]);
  if (!source?.ok) {
    throw new DeviceControlRefusal(
      'INPUT_UNAVAILABLE',
      `${target.machine} cannot list its devices: ${source?.detail ?? 'no answer'}.`,
    );
  }
  return { inventory, configured, problems };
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
      return run && (runTitle(run) || undefined);
    },
  };
}

const runTitle = (run: Run) =>
  (run.summary ? taskTitleText(run.summary) : '') || run.ticketOrPr || '';
const runLabel = (run: Run) => runTitle(run) || `run:${run.id.slice(0, 8)}`;

/** Each slot's unfinished run or working agent, named only to a caller who may read it. */
function readActiveRuns(
  slots: Awaited<ReturnType<typeof loadFleetStatus>>['slots'],
  owned: ReadonlySet<string> | undefined,
): Map<string, FleetDeviceHolder> {
  const active = new Map<string, FleetDeviceHolder>();
  for (const { slot: slotId, currentRunId, agent } of slots) {
    const found = slotAutomation(slotId, currentRunId, agent);
    if (!found) continue;
    const { run } = found;
    const owner = run?.createdByPrincipalId ?? run?.nativeOwnerPrincipalId;
    active.set(
      slotId,
      !owned || (owner !== undefined && owned.has(owner))
        ? { label: run ? runLabel(run) : 'working agent', runId: run?.id ?? '', slotId }
        : { redacted: true, label: 'another principal' },
    );
  }
  return active;
}

function withLiveState(
  { device, physicalIds }: MachineDevices['devices'][number],
  snapshot: RuntimeCapabilityStoreSnapshot,
  viewer: LeaseViewer,
  principal: Principal | undefined,
  owned: ReadonlySet<string> | undefined,
  activeRuns: ReadonlyMap<string, FleetDeviceHolder>,
): FleetDevice {
  const lease = device.shared && sharedLeaseView(snapshot, device.shared.physicalId, viewer);
  const slotIds = new Set(device.slots.map(({ slotId }) => slotId));
  const own = device.direct && directSlotDevice(device.direct)?.physicalId;
  const control = [...physicalIds, ...(own ? [own] : [])]
    .map(controlOfDevice)
    .find((held) => held !== undefined);
  const holder = control?.caller.principal;
  return {
    ...device,
    activeRuns: [...slotIds].flatMap((slotId) => activeRuns.get(slotId) ?? []),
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
  const activeRuns = readActiveRuns(fleet.slots, ownedPrincipalIds);
  return {
    devices: machines.flatMap(({ devices }) =>
      devices.map((entry) =>
        withLiveState(entry, snapshot, viewer, principal, ownedPrincipalIds, activeRuns),
      ),
    ),
    machines: machines.map(({ machine }) => machine),
    generatedAt: new Date().toISOString(),
  };
}
