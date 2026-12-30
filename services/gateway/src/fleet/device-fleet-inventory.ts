import {
  DeviceControlRefusal,
  type DeviceInventoryEntry,
  type DeviceInventoryFleetParams,
  type DeviceInventoryFleetResult,
  type DeviceInventoryResult,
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
  leaseDevices,
  type SlotDevice,
  slotDevices,
} from '../device-control/slot-devices.js';
import { getCachedRunWithArchived, getRun } from '../runs/store.js';
import { holdsClaim } from '../runtime-capabilities/registry/lease-predicates.js';
import { getRuntimeCapabilityRegistry } from '../runtime-capabilities/registry-handle.js';
import type { RuntimeCapabilityStoreSnapshot } from '../runtime-capabilities/store.js';
import { resolveWorkbenchPrincipalScope } from '../workbench/principal-scope.js';

import {
  buildFleetDevices,
  claimsDevice,
  type DeviceReach,
  deviceReach,
  directBinding,
  directDeviceOwners,
  type LeaseViewer,
  sharedLeaseView,
} from './device-fleet-model.js';
import {
  clearDeviceInventoryCache,
  isEmulatorTransport,
  readDeviceInventory,
} from './device-inventory.js';
import { readMachinePoolSnapshot } from './machine-pool-snapshot.js';
import { getNode } from './machine-registry.js';
import { loadFleetStatus } from './state.js';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface MachineDevices {
  machine: FleetDeviceMachine;
  /** What each slot's live lease drives, which need not be the device it configures. */
  leased: SlotDevice[];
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

/** Every device a live lease names on a machine: a run can be sent to one no slot configures. */
async function leasedDevices(machine: string, slotIds: readonly string[]): Promise<SlotDevice[]> {
  const { leases } = await getRuntimeCapabilityRegistry().snapshot();
  return leases
    .filter((lease) => holdsClaim(lease) && slotIds.includes(lease.slotId))
    .flatMap(({ id, slotId, parameters }) =>
      leaseDevices({ slotId, machine, resourceId: `lease:${id}` }, parameters),
    );
}

/** What stands between a person and a device: every slot's configuration, and every live lease. */
async function machineClaims(machine: string) {
  const slotIds = poolSlotIds(machine);
  const [{ devices: configured, problems }, leased] = await Promise.all([
    configuredDevices(slotIds),
    leasedDevices(machine, slotIds),
  ]);
  return { claims: [...configured, ...leased], leased, problems };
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
  const { claims, leased, problems: unread } = await machineClaims(machine);
  try {
    const inventory = await readDeviceInventory(slotIds[0]!, { refresh });
    // A slot that could not be read may be the one that owns a device.
    const offered = new Map(
      problems.length || unread.length
        ? []
        : buildFleetDevices(machine, listed(inventory), claims).map(({ device }) => [
            device.id,
            directBinding(device, claims),
          ]),
    );
    return {
      leased,
      machine: {
        machine,
        online,
        collectedAt: inventory.collectedAt,
        sources: machineSources(inventory.sources, configured),
        ...(problems.length ? { detail: problems.join('; ') } : {}),
      },
      devices: buildFleetDevices(machine, listed(inventory), configured).map((entry) => {
        const direct = offered.get(entry.device.id);
        return direct ? { ...entry, device: { ...entry.device, direct } } : entry;
      }),
    };
  } catch (error) {
    // Its configured devices still show, without a state: the machine is what cannot be read.
    return {
      leased,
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

/** Phones are listed for people; only the rest can be the target of a run. */
const listed = ({ devices, phones = [] }: DeviceInventoryResult) => [...devices, ...phones];

const PLATFORM_TOOL = { ios: 'simctl', android: 'adb' } as const;

const RELIST_TRIES = 3;

/**
 * Lists a machine's devices anew after one was started or stopped. While a simulator boots,
 * `simctl` can be too slow to answer, and a client that asked then would be left without it.
 */
export async function relistDevices({ machine, platform }: SlotDevice): Promise<void> {
  clearDeviceInventoryCache();
  const { slots } = await loadFleetStatus(false, false);
  const asking = slots.find((row) => row.machine === machine)?.slot;
  for (let tries = 0; asking && tries < RELIST_TRIES; tries++) {
    const { sources } = await readDeviceInventory(asking, { refresh: true });
    if (sources.find(({ tool }) => tool === PLATFORM_TOOL[platform])?.ok) return;
  }
}

/**
 * The physical device behind a slot's configured name, and every slot that can reach it, read
 * from the machine now. Refuses when the machine cannot say: an alias would slip past the fence.
 */
export async function readDeviceReach(
  target: SlotDevice,
): Promise<DeviceReach & { direct?: { machine: string; entry: DeviceInventoryEntry } }> {
  if (directDeviceMachine(target.slotId) === undefined) {
    const { inventory, configured } = await readTargetMachine(target, true);
    return deviceReach(target, listed(inventory), configured);
  }
  const { device, entry, slotIds } = await readDirectDeviceOwners(target, true);
  assertUnassigned(target, slotIds);
  return { deviceKey: device.id, slotIds: [], direct: { machine: target.machine, entry } };
}

function assertUnassigned({ physicalId }: SlotDevice, slotIds: readonly string[]): void {
  if (slotIds.length === 0) return;
  throw new DeviceControlRefusal(
    'STALE_CONTROL_EPOCH',
    `${physicalId} belongs to ${slotIds.join(', ')}; open it through that slot.`,
  );
}

/** Refuses a direct target that is not listed, or that a slot has or may have a claim on. */
export async function assertDirectDevice(target: AddressedDevice): Promise<DeviceInventoryEntry> {
  const { entry, slotIds } = await readDirectDeviceOwners(target, false);
  assertUnassigned(target, slotIds);
  return entry;
}

const unreadableSlot = (machine: string, problems: readonly string[]) =>
  `a slot on ${machine} could not be read, so nobody can tell whether the device is free: ${problems.join('; ')}`;

/**
 * Why a device in direct use may no longer be, or null. It asks no tool: the device is the one
 * listed when the use began, so only slots and leases can have changed. Unreadable counts as taken.
 */
export async function directUseEnded(
  target: SlotDevice,
  entry: DeviceInventoryEntry,
): Promise<string | null> {
  try {
    const { claims, problems } = await machineClaims(target.machine);
    if (problems.length) return unreadableSlot(target.machine, problems);
    const slotIds = directDeviceOwners(target, [entry], claims)?.slotIds ?? [];
    return slotIds.length ? `the device now belongs to ${slotIds.join(', ')}.` : null;
  } catch (error) {
    return `nobody can tell whether the device is still free: ${errorText(error)}`;
  }
}

/** Slot configuration is read now; the machine's device list may be the cached one. */
async function readDirectDeviceOwners(target: SlotDevice, refresh: boolean) {
  const read = async (fresh: boolean) => {
    const { inventory, configured, problems } = await readTargetMachine(target, fresh);
    if (problems.length) {
      throw new DeviceControlRefusal('INPUT_UNAVAILABLE', unreadableSlot(target.machine, problems));
    }
    return {
      cached: inventory.cached,
      found: directDeviceOwners(target, listed(inventory), configured),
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

async function statusRowDevices(machine: string) {
  const { slots } = await loadFleetStatus(false, false);
  const { devices: configured, problems } = await configuredDevices(
    slots.filter((row) => row.machine === machine).map(({ slot }) => slot),
  );
  return { configured, problems };
}

async function readTargetMachine(target: SlotDevice, refresh: boolean) {
  const direct = directDeviceMachine(target.slotId) !== undefined;
  // The tools answer for the host, so any of its slots can ask about a device no slot has.
  const asking = direct ? poolSlotIds(target.machine)[0] : target.slotId;
  if (!asking) {
    throw new DeviceControlRefusal('INPUT_UNAVAILABLE', `${target.machine} has no slots.`);
  }
  const [{ configured, problems }, inventory] = await Promise.all([
    direct
      ? machineClaims(target.machine).then(({ claims, ...rest }) => ({
          ...rest,
          configured: claims,
        }))
      : statusRowDevices(target.machine),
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
  leased: readonly SlotDevice[],
): FleetDevice {
  const lease = device.shared && sharedLeaseView(snapshot, device.shared.physicalId, viewer);
  // A run sent here from its own slot's device uses this one, although no slot configures it.
  const slotIds = new Set(
    [...device.slots, ...leased.filter((claim) => claimsDevice(claim, device))].map(
      ({ slotId }) => slotId,
    ),
  );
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
    devices: machines.flatMap(({ devices, leased }) =>
      devices.map((entry) =>
        withLiveState(entry, snapshot, viewer, principal, ownedPrincipalIds, activeRuns, leased),
      ),
    ),
    machines: machines.map(({ machine }) => machine),
    generatedAt: new Date().toISOString(),
  };
}
