// Pure decisions about a fleet device: who holds it, and why it cannot be used right now.
import type { DeviceControlSession, FleetDevice } from '@farmslot/protocol';

import type { PaintedFrame } from '../stream-feed/painted-frame.js';

export interface DeviceSlotBinding {
  slotId: string;
  resourceId: string;
}

/** The holder's slot when it may be named, else the first slot that configures the device. */
export function deviceBinding(device: FleetDevice): DeviceSlotBinding | null {
  const holder = device.lease?.holder;
  const holderSlot = holder && !holder.redacted ? holder.slotId : undefined;
  return device.slots.find((slot) => slot.slotId === holderSlot) ?? device.slots[0] ?? null;
}

/** The run a take-over would pause, by the name its badge shows. */
export function deviceHolderRun(device: FleetDevice): string | null {
  const holder = device.lease?.holder;
  return holder && !holder.redacted ? holder.label : null;
}

export const isQuarantined = (device: FleetDevice): boolean =>
  device.lease?.state === 'quarantined';

export const isForeignHeld = (device: FleetDevice): boolean =>
  device.lease?.holder.redacted === true && !isQuarantined(device);

export interface DeviceLeaseBadge {
  tone: 'idle' | 'run' | 'human' | 'foreign' | 'error';
  text: string;
}

export function deviceLeaseBadge(device: FleetDevice): DeviceLeaseBadge {
  if (isQuarantined(device)) return { tone: 'error', text: 'quarantined' };
  if (device.control)
    return {
      tone: 'human',
      text: device.control.mine ? 'you control it' : `controlled by ${device.control.label}`,
    };
  const lease = device.lease;
  if (!lease) return { tone: 'idle', text: 'free' };
  const state = lease.state === 'ready' ? '' : ` · ${lease.state}`;
  return {
    tone: lease.holder.redacted ? 'foreign' : 'run',
    text: `${lease.holder.label}${state}`,
  };
}

/** Why Take control cannot even be asked for; null when the gateway should decide. */
export function controlBlock(device: FleetDevice): string | null {
  if (device.slots.length === 0) return 'No slot is configured to use this device.';
  if (isQuarantined(device)) return 'Quarantined. Clean it first.';
  if (isForeignHeld(device)) return 'Held by another principal.';
  if (device.control)
    return device.control.mine
      ? 'You control it from another tab.'
      : `Controlled by ${device.control.label}.`;
  if (device.shared && !device.shared.dedicated)
    return 'Not marked as dedicated to testing, so nobody can control it from here.';
  if (device.shared && device.lease?.state !== 'ready')
    return 'Shared device with no open run window. Start a run that uses it first.';
  return null;
}

/** Why there is no live picture; null when the feed should subscribe. */
export function streamBlock(device: FleetDevice): string | null {
  if (!device.running) return `Not running${device.state ? ` (${device.state})` : ''}.`;
  if (device.slots.length === 0) return 'No slot is configured to stream this device.';
  if (isForeignHeld(device)) return 'In use by another principal. Its screen stays private.';
  return null;
}

/** Why a tap would not be sent although control is held. */
export function inputBlock(
  session: DeviceControlSession,
  painted: PaintedFrame | null,
): string | null {
  if (session.inputCapability === 'blocked-oem-security')
    return (
      session.inputDetail ??
      'The phone blocks injected input. Turn on USB debugging (Security settings) on it.'
    );
  if (!painted) return 'Waiting for a live picture before input can be sent.';
  if (!painted.geometryTrusted)
    return 'Input is off: the picture cannot be matched to the device screen, so a tap could land in the wrong place.';
  return null;
}
