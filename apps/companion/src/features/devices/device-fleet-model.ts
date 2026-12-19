import {
  type DeviceInventoryFleetResult,
  type FleetDevice,
  type FleetDeviceLease,
  type FleetDeviceMachine,
  Methods,
  type ScreenStreamTier,
} from '@farmslot/protocol';
import { resourceQuery, type ResourceQueryState } from '@farmslot/protocol/client-cache';

export const deviceFleetQuery = resourceQuery<DeviceInventoryFleetResult>(
  Methods.DEVICE_INVENTORY_FLEET,
);

export type BadgeTone = 'good' | 'info' | 'warn' | 'bad';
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
    if (!source.ok)
      problems.push(`${source.tool} failed${source.detail ? `: ${source.detail}` : ''}`);
  return problems;
}

/** A foreign holder has no run or slot to show, only the gateway's redacted label. */
export function holderLabel({ holder }: FleetDeviceLease): string {
  return holder.redacted ? holder.label : `${holder.label} · ${holder.slotId}`;
}

export function deviceBadges(device: FleetDevice): DeviceBadge[] {
  const badges: DeviceBadge[] = [
    {
      label: device.state ?? (device.running ? 'Running' : 'State unknown'),
      tone: device.running ? 'good' : 'info',
    },
  ];
  const { lease, control } = device;
  if (lease?.state === 'quarantined') badges.push({ label: 'Quarantined', tone: 'bad' });
  else if (lease) badges.push({ label: `Lease ${lease.state}`, tone: 'info' });
  if (lease && lease.waiters > 0) badges.push({ label: `${lease.waiters} waiting`, tone: 'warn' });
  if (control)
    badges.push({
      label: control.mine ? 'You have control' : `Controlled by ${control.label}`,
      tone: 'warn',
    });
  return badges;
}

export function quarantineReason(device: FleetDevice): string | null {
  if (device.lease?.state !== 'quarantined') return null;
  return device.lease.quarantineReason ?? 'The gateway gave no reason.';
}

/** The slot to view and control through: the visible holder's, else the first that names it. */
export function deviceTarget(device: FleetDevice): FleetDevice['slots'][number] | undefined {
  const holder = device.lease?.holder;
  const held = holder && !holder.redacted ? holder.slotId : undefined;
  return device.slots.find(({ slotId }) => slotId === held) ?? device.slots[0];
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
