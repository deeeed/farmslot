import {
  type DeviceInventoryFleetResult,
  deviceSlotSummary,
  type FleetDevice,
  type FleetDeviceLease,
  type FleetDeviceMachine,
  isDeviceQuarantined,
  isDeviceUnmanaged,
  Methods,
  type ScreenStreamTier,
} from '@farmslot/protocol';
import { resourceQuery, type ResourceQueryState } from '@farmslot/protocol/client-cache';

export const deviceFleetQuery = resourceQuery<DeviceInventoryFleetResult>(
  Methods.DEVICE_INVENTORY_FLEET,
);

export type BadgeTone = 'info' | 'warn' | 'bad';
export interface DeviceBadge {
  label: string;
  tone: BadgeTone;
}

export interface DeviceSection {
  machine: FleetDeviceMachine;
  /** Host problems that can hide devices, in plain words. */
  problems: string[];
  data: FleetDevice[];
}

export const PLATFORM_LABELS: Record<FleetDevice['platform'], string> = {
  ios: 'iOS',
  android: 'Android',
};

/** Every host gets a section, including one with no devices to show: its problem is the news. */
export function deviceSections(
  fleet: DeviceInventoryFleetResult,
  machines: readonly string[],
): DeviceSection[] {
  return fleet.machines
    .filter(({ machine }) => machines.length === 0 || machines.includes(machine))
    .map((machine) => ({
      machine,
      problems: machineProblems(machine),
      data: fleet.devices.filter((device) => device.machine === machine.machine),
    }));
}

function machineProblems(machine: FleetDeviceMachine): string[] {
  const problems = machine.online ? [] : ['Host offline'];
  if (machine.detail) problems.push(machine.detail);
  for (const source of machine.sources)
    if (source.notInstalled) problems.push(`${source.tool} is not installed on this host`);
    else if (!source.ok)
      problems.push(`${source.tool} failed${source.detail ? `: ${source.detail}` : ''}`);
  return problems;
}

/** A foreign holder has no run or slot to show, only the gateway's redacted label. */
export function holderLabel({ holder }: FleetDeviceLease): string {
  return holder.redacted ? holder.label : `${holder.label} · ${holder.slotId}`;
}

/** Pills for who has a device, why it cannot be used, and how many slots may use it. */
export function deviceBadges(device: FleetDevice): DeviceBadge[] {
  const { lease, control } = device;
  const badges: DeviceBadge[] = [];
  if (isDeviceQuarantined(device)) badges.push({ label: 'Quarantined', tone: 'bad' });
  if (control)
    badges.push({
      label: control.mine ? 'You control it' : `Controlled by ${control.label}`,
      tone: 'warn',
    });
  if (lease) {
    const settled = lease.state === 'ready' || lease.state === 'quarantined';
    badges.push({
      label: `Held by ${holderLabel(lease)}${settled ? '' : ` · ${lease.state}`}`,
      tone: lease.holder.redacted ? 'warn' : 'info',
    });
    if (lease.waiters > 0) badges.push({ label: `${lease.waiters} waiting`, tone: 'warn' });
  }
  const { slots, runs } = deviceSlotSummary(device);
  const [run] = runs;
  if (run)
    badges.push({ label: runs.length > 1 ? `${runs.length} active runs` : run, tone: 'warn' });
  const holder = lease && !lease.holder.redacted ? lease.holder.slotId : undefined;
  const several = new Set(device.slots.map(({ slotId }) => slotId)).size > 1;
  const idle = !lease && !control && device.activeRuns?.length === 0;
  if (several) badges.push({ label: `${slots}${idle ? ' · idle' : ''}`, tone: 'info' });
  else if (slots && slots !== holder && slots !== device.name)
    badges.push({ label: `Slot ${slots}`, tone: 'info' });
  if (isDeviceUnmanaged(device) && device.running)
    badges.push({ label: 'Unmanaged', tone: 'info' });
  return badges;
}

export function quarantineReason(device: FleetDevice): string | null {
  if (!isDeviceQuarantined(device)) return null;
  return device.lease?.quarantineReason ?? 'The gateway gave no reason.';
}

/** `auto` watches at 15 FPS and asks for 60 while the operator drives: a host serves two 60s. */
export function streamTier(choice: 'auto' | '15' | '60', controlling: boolean): ScreenStreamTier {
  if (choice === 'auto') return controlling ? 'focus' : 'grid';
  return choice === '60' ? 'focus' : 'grid';
}

/** The gateway keeps device methods to administrators. */
export function deviceRefusal(observation: ResourceQueryState): string | null {
  return observation.error?.code === 'AUTH_FORBIDDEN'
    ? `Devices need an administrator account on this gateway. ${observation.error.message}`
    : null;
}
