// Pure model of the `#devices` hub: which devices show, and what the grid wall streams.
import type { FleetDevice, FleetDeviceMachine } from '@farmslot/protocol';

import { deviceBinding, streamBlock } from '../device-control/device-control-model.js';

export const DEVICE_LAYOUTS = ['auto', '1x1', '2x1', '2x2', '3x2', '4x2'] as const;
export type DeviceLayout = (typeof DEVICE_LAYOUTS)[number];

/** One browser connection carries eight streams: the frame envelope has a 3-bit stream index. */
export const MAX_WALL_STREAMS = 8;

/** `devicePanes` and `pausedDevicePanes`: `<slotId>:<resourceId>` keys, in wall order. */
export interface WallPanes {
  panes: readonly string[];
  paused: readonly string[];
}

export interface WallTile {
  key: string;
  slotId: string;
  resourceId: string;
  /** Absent for a linked pane the inventory does not list, such as a browser. */
  device?: FleetDevice;
  state: 'live' | 'paused' | 'standby';
}

const bindingKey = (slot: { slotId: string; resourceId: string }) =>
  `${slot.slotId}:${slot.resourceId}`;

export function parsePaneKey(key: string): { slotId: string; resourceId: string } | null {
  const at = key.indexOf(':');
  return at > 0 && at < key.length - 1
    ? { slotId: key.slice(0, at), resourceId: key.slice(at + 1) }
    : null;
}

export function startPane({ panes, paused }: WallPanes, key: string): WallPanes {
  return {
    panes: panes.includes(key) ? panes : [...panes, key],
    paused: paused.filter((other) => other !== key),
  };
}

export function pausePane({ panes, paused }: WallPanes, key: string): WallPanes {
  return { panes, paused: paused.includes(key) ? paused : [...paused, key] };
}

export function closePane({ panes, paused }: WallPanes, key: string): WallPanes {
  return {
    panes: panes.filter((other) => other !== key),
    paused: paused.filter((other) => other !== key),
  };
}

/** Streams what is already open first, then every other device that can be shown. */
export function streamAllPanes(state: WallPanes, devices: readonly FleetDevice[]): WallPanes {
  const opened = new Set(state.panes);
  const added = devices.flatMap((device) => {
    const binding = deviceBinding(device);
    const shown = device.slots.some((slot) => opened.has(bindingKey(slot)));
    return binding && !shown && streamBlock(device) === null && !isOut(device)
      ? [bindingKey(binding)]
      : [];
  });
  const panes = [...state.panes, ...added];
  return { panes, paused: panes.slice(MAX_WALL_STREAMS) };
}

export const pauseAllPanes = ({ panes }: WallPanes): WallPanes => ({ panes, paused: panes });

/** A host lists every simulator and AVD it has installed; most are neither on nor any slot's. */
export const isIdleExtra = (device: FleetDevice): boolean =>
  !device.running && device.slots.length === 0 && !device.lease;

const isOut = (device: FleetDevice) => device.lease?.state === 'quarantined';

export function layoutColumns(layout: DeviceLayout): number | null {
  return layout === 'auto' ? null : Number(layout.split('x')[0]);
}

function layoutTiles(layout: DeviceLayout): number {
  const [columns = 1, rows = 1] = layout.split('x').map(Number);
  return columns * rows;
}

/** Open panes in link order, then every other device that is on or belongs to a slot. */
export function wallTiles(
  state: WallPanes,
  devices: readonly FleetDevice[],
  layout: DeviceLayout,
): WallTile[] {
  const open = [...new Set(state.panes)].flatMap((key): WallTile[] => {
    const binding = parsePaneKey(key);
    if (!binding) return [];
    const device = devices.find((candidate) =>
      candidate.slots.some((slot) => bindingKey(slot) === key),
    );
    return [{ key, ...binding, device, state: state.paused.includes(key) ? 'paused' : 'live' }];
  });
  let live = 0;
  for (const tile of open)
    if (tile.state === 'live' && ++live > MAX_WALL_STREAMS) tile.state = 'paused';
  const shown = new Set(open.map((tile) => tile.device?.id));
  const standby = devices
    .filter((device) => !shown.has(device.id) && !isIdleExtra(device))
    .map((device): WallTile => {
      const binding = deviceBinding(device);
      return {
        key: device.id,
        slotId: binding?.slotId ?? '',
        resourceId: binding?.resourceId ?? '',
        device,
        state: 'standby',
      };
    });
  const tiles = [...open, ...standby];
  return layout === 'auto' ? tiles : tiles.slice(0, layoutTiles(layout));
}

export interface MachineGroup {
  machine: FleetDeviceMachine;
  devices: FleetDevice[];
}

/** Every known machine stays listed, so an offline one is visible instead of missing. */
export function machineGroups(
  machines: readonly FleetDeviceMachine[],
  devices: readonly FleetDevice[],
  selected: readonly string[],
): MachineGroup[] {
  return machines
    .filter(({ machine }) => selected.length === 0 || selected.includes(machine))
    .map((machine) => ({
      machine,
      devices: devices.filter((device) => device.machine === machine.machine),
    }));
}

/** The linked device, or the first running one when the link names none. */
export function focusedDevice(
  devices: readonly FleetDevice[],
  focus: string,
): FleetDevice | undefined {
  if (focus) return devices.find((device) => device.id === focus);
  return devices.find((device) => streamBlock(device) === null && !isOut(device)) ?? devices[0];
}
