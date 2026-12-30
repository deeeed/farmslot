// Pure model of the `#devices` hub: which devices show, and what the grid wall streams.
import {
  deviceBinding,
  deviceStreamBlock,
  type FleetDevice,
  type FleetDeviceMachine,
  type ResourceStatus,
  type SlotResource,
  type SlotStatus,
} from '@farmslot/protocol';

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

/** Every pane that shows this device: one per slot, or its own when no slot has it. */
const bindingsOf = (device: FleetDevice) =>
  device.slots.length === 0 && device.direct ? [device.direct] : device.slots;

export function parsePaneKey(key: string): { slotId: string; resourceId: string } | null {
  const at = key.indexOf(':');
  return at > 0 && at < key.length - 1
    ? { slotId: key.slice(0, at), resourceId: key.slice(at + 1) }
    : null;
}

/** The panes that stream: the first ones that are not paused, up to what one connection carries. */
export function livePanes({ panes, paused }: WallPanes): string[] {
  return [...new Set(panes)]
    .filter((key) => parsePaneKey(key) && !paused.includes(key))
    .slice(0, MAX_WALL_STREAMS);
}

export const wallIsFull = (state: WallPanes): boolean =>
  livePanes(state).length >= MAX_WALL_STREAMS;

/**
 * Streams the asked pane, also when the link holds more than one connection carries: what is past
 * the limit is paused by name then, so the place this one takes is the free one.
 */
export function startPane(state: WallPanes, key: string): WallPanes {
  const live = livePanes(state);
  if (live.includes(key) || live.length >= MAX_WALL_STREAMS) return state;
  const panes = state.panes.includes(key) ? state.panes : [...state.panes, key];
  return { panes, paused: panes.filter((other) => other !== key && !live.includes(other)) };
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
    const shown = bindingsOf(device).some((slot) => opened.has(bindingKey(slot)));
    return binding && !shown && deviceStreamBlock(device) === null && !isOut(device)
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
  const live = livePanes(state);
  const open = [...new Set(state.panes)].flatMap((key): WallTile[] => {
    const binding = parsePaneKey(key);
    if (!binding) return [];
    const device = devices.find((candidate) =>
      bindingsOf(candidate).some((slot) => bindingKey(slot) === key),
    );
    return [{ key, ...binding, device, state: live.includes(key) ? 'live' : 'paused' }];
  });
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

export interface OtherStream {
  key: string;
  label: string;
  status: ResourceStatus;
}

/** What a slot can stream that is not a phone or simulator of the inventory, such as a browser. */
export function otherStreams(
  slot: Pick<SlotStatus, 'slot' | 'platform'>,
  resources: readonly SlotResource[],
  devices: readonly FleetDevice[],
): OtherStream[] {
  const listed = new Set(devices.flatMap((device) => device.slots.map(bindingKey)));
  return resources
    .filter(({ definition: { streamable, type, platform } }) => {
      if (!streamable) return false;
      // A project declares every platform's devices and browsers; a slot has only its own.
      return !platform || (type !== 'device' && type !== 'browser') || platform === slot.platform;
    })
    .map(({ id, definition, status }) => ({
      key: bindingKey({ slotId: slot.slot, resourceId: id }),
      label: `${slot.slot} / ${definition.label}`,
      status,
    }))
    .filter(({ key }) => !listed.has(key));
}
