import {
  type FleetDevice,
  type FleetDeviceMachine,
  isDeviceQuarantined,
  viewChoiceField,
  viewListField,
  viewTextField,
  viewToggleMapField,
} from '@farmslot/protocol';

import { type DeviceSection, holderLabel, PLATFORM_LABELS } from './device-fleet-model';

export const DEVICE_STATE_FILTERS = ['all', 'running', 'busy', 'quarantined'] as const;
export type DeviceStateFilter = (typeof DEVICE_STATE_FILTERS)[number];
export const DEVICE_KINDS = ['physical', 'simulator'] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];
export const DEVICE_PLATFORMS = ['ios', 'android'] as const;

export interface DeviceFilters {
  query: string;
  state: DeviceStateFilter;
  kind: DeviceKind | null;
  platform: FleetDevice['platform'] | null;
  host: string;
}

/** `kind` carries both hardware and platform: `kind=physical,ios`. */
export const DEVICE_LIST_FIELDS = {
  state: viewChoiceField<DeviceStateFilter>('state', 'all', DEVICE_STATE_FILTERS),
  kinds: viewListField('kind', [], 'csv'),
  host: viewTextField('host'),
  folds: viewToggleMapField('folds'),
} as const;

export const hostFoldId = (machine: string): string => `device-host:${machine}`;
export const idleFoldId = (machine: string): string => `device-idle:${machine}`;

const SIMCTL_UDID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const IPHONE_UDID = /^([0-9a-f]{8}-[0-9a-f]{16}|[0-9a-f]{40})$/i;
/** A USB serial (one case, unlike an AVD named `Pixel9Pro`), `host:port`, or adb's own name for a phone paired over Wi-Fi. */
const PHONE_SERIAL = /^((?=.*\d)([0-9A-Z]{8,}|[0-9a-f]{8,})|[\w.-]+:\d+|adb-.+\._tcp\.?)$/;

/**
 * The fleet record has no hardware field, so this reads what each tool can name: simctl lists only
 * simulators, `emulator -list-avds` says `available`, and adb calls an emulator `emulator-<port>`.
 * Null when an Android device no tool lists has a name that could be a serial or an AVD.
 */
export function deviceKind({ platform, canonicalId, state }: FleetDevice): DeviceKind | null {
  if (platform === 'ios') return IPHONE_UDID.test(canonicalId) ? 'physical' : 'simulator';
  if (/^emulator-\d+$/.test(canonicalId) || state === 'available') return 'simulator';
  // Any other adb state belongs to a phone; unlisted, only the configured name is left to read.
  return state !== null || PHONE_SERIAL.test(canonicalId) ? 'physical' : null;
}

export const isDeviceBusy = (device: FleetDevice): boolean =>
  !isDeviceQuarantined(device) && Boolean(device.lease || device.control);

const SIMCTL_OFF = 'Shutdown';
/** An AVD that can be started. Its tool does not say whether it is running. */
const AVD_LISTED = 'available';

/** A simulator nobody runs or holds. One whose state no tool reported is not called idle. */
export const isIdleSimulator = (device: FleetDevice): boolean =>
  !device.running &&
  !device.lease &&
  !device.control &&
  (device.state === SIMCTL_OFF || device.state === AVD_LISTED);

export function deviceStateLabel({ running, state }: FleetDevice): string {
  if (running) return 'Running';
  if (state === null) return 'State unknown';
  if (state === AVD_LISTED) return 'Available';
  return state === SIMCTL_OFF ? 'Shut down' : state;
}

/** A simulator's UDID is long and its name often repeated; the tail tells two apart. */
export function shortDeviceId({ canonicalId }: FleetDevice): string {
  return SIMCTL_UDID.test(canonicalId) || IPHONE_UDID.test(canonicalId)
    ? `…${canonicalId.slice(-6)}`
    : canonicalId;
}

function deviceRank(device: FleetDevice): number {
  if (isDeviceQuarantined(device)) return 0;
  if (isDeviceBusy(device)) return 1;
  if (device.running) return 2;
  if (deviceKind(device) === 'physical') return 3;
  return device.slots.length > 0 ? 4 : 5;
}

/** What needs a person first, then what is usable now; phones lead within a rank. */
export function sortDevices(devices: readonly FleetDevice[]): FleetDevice[] {
  return devices
    .map((device) => ({ device, rank: deviceRank(device), kind: deviceKind(device) ?? 'unknown' }))
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        a.kind.localeCompare(b.kind) ||
        a.device.name.localeCompare(b.device.name, undefined, { numeric: true }) ||
        a.device.id.localeCompare(b.device.id),
    )
    .map(({ device }) => device);
}

const queryWords = (query: string): string[] => query.toLowerCase().split(/\s+/).filter(Boolean);

function searchText(device: FleetDevice): string {
  return [
    device.name,
    device.machine,
    device.canonicalId,
    PLATFORM_LABELS[device.platform],
    deviceKind(device) ?? '',
    deviceStateLabel(device),
    device.lease ? holderLabel(device.lease) : '',
    device.control?.label ?? '',
    ...device.slots.map(({ slotId }) => slotId),
  ]
    .join('\n')
    .toLowerCase();
}

function inState(device: FleetDevice, state: DeviceStateFilter): boolean {
  switch (state) {
    case 'all':
      return true;
    case 'running':
      return device.running;
    case 'busy':
      return isDeviceBusy(device);
    case 'quarantined':
      return isDeviceQuarantined(device);
  }
}

/** Every filter but State, so each State chip can count what it would show. */
function matchesScope(device: FleetDevice, filters: DeviceFilters, words: string[]): boolean {
  if (filters.host && device.machine !== filters.host) return false;
  if (filters.platform && device.platform !== filters.platform) return false;
  if (filters.kind && deviceKind(device) !== filters.kind) return false;
  if (words.length === 0) return true;
  const text = searchText(device);
  return words.every((word) => text.includes(word));
}

export function activeFilterCount(filters: DeviceFilters): number {
  return [
    queryWords(filters.query).length > 0,
    filters.state !== 'all',
    filters.kind,
    filters.platform,
    filters.host,
  ].filter(Boolean).length;
}

export interface DeviceHostItem {
  type: 'host';
  machine: FleetDeviceMachine;
  problems: string[];
  running: number;
  total: number;
  /** How many devices pass the filters; null when nothing is filtered. */
  matches: number | null;
  collapsed: boolean;
  /** A search shows every match, so its hosts cannot be closed over them. */
  collapsible: boolean;
}

export type DeviceListItem =
  | DeviceHostItem
  | { type: 'device'; device: FleetDevice }
  | {
      type: 'idle';
      machine: string;
      count: number;
      /** Every one is known to be off; a listed AVD is only known to be available. */
      allShutDown: boolean;
      expanded: boolean;
    }
  | { type: 'no-match' };

export interface DeviceListView {
  items: DeviceListItem[];
  /** The devices that pass the filters, in fleet order. */
  matches: FleetDevice[];
  fleet: { running: number; physical: number; total: number };
  stateCounts: Record<DeviceStateFilter, number>;
  hosts: string[];
  filterCount: number;
}

export function deviceListItemKey(item: DeviceListItem): string {
  switch (item.type) {
    case 'host':
      return `host:${item.machine.machine}`;
    case 'device':
      return `device:${item.device.id}`;
    case 'idle':
      return `idle:${item.machine}`;
    case 'no-match':
      return 'no-match';
  }
}

const runningCount = (devices: readonly FleetDevice[]) =>
  devices.filter(({ running }) => running).length;

function hostItems(
  { machine, problems, data }: DeviceSection,
  matched: readonly FleetDevice[],
  filtered: boolean,
  searching: boolean,
  folds: Readonly<Record<string, boolean>>,
): DeviceListItem[] {
  const name = machine.machine;
  const collapsible = !searching && matched.length > 0;
  const collapsed = collapsible && folds[hostFoldId(name)] === true;
  const host: DeviceHostItem = {
    type: 'host',
    machine,
    problems,
    running: runningCount(data),
    total: data.length,
    matches: filtered ? matched.length : null,
    collapsed,
    collapsible,
  };
  if (collapsed) return [host];
  const asItem = (device: FleetDevice): DeviceListItem => ({ type: 'device', device });
  const sorted = sortDevices(matched);
  const idle = searching ? [] : sorted.filter(isIdleSimulator);
  if (idle.length === 0) return [host, ...sorted.map(asItem)];
  const expanded = folds[idleFoldId(name)] === true;
  return [
    host,
    ...sorted.filter((device) => !isIdleSimulator(device)).map(asItem),
    {
      type: 'idle',
      machine: name,
      count: idle.length,
      allShutDown: idle.every(({ state }) => state === SIMCTL_OFF),
      expanded,
    },
    ...(expanded ? idle.map(asItem) : []),
  ];
}

export function buildDeviceList(
  sections: readonly DeviceSection[],
  filters: DeviceFilters,
  folds: Readonly<Record<string, boolean>>,
): DeviceListView {
  const words = queryWords(filters.query);
  const filterCount = activeFilterCount(filters);
  const filtered = filterCount > 0;
  const devices = sections.flatMap(({ data }) => data);
  const scoped = devices.filter((device) => matchesScope(device, filters, words));
  const matches = scoped.filter((device) => inState(device, filters.state));
  const matched = new Set(matches);
  const items = sections.flatMap((section) => {
    if (filters.host && section.machine.machine !== filters.host) return [];
    const own = section.data.filter((device) => matched.has(device));
    // A host with a problem may be hiding the device being looked for, so it stays.
    if (filtered && own.length === 0 && section.problems.length === 0) return [];
    return hostItems(section, own, filtered, words.length > 0, folds);
  });
  return {
    items: filtered && matches.length === 0 ? [{ type: 'no-match' }, ...items] : items,
    matches,
    fleet: {
      running: runningCount(devices),
      physical: devices.filter((device) => deviceKind(device) === 'physical').length,
      total: devices.length,
    },
    stateCounts: {
      all: scoped.length,
      running: runningCount(scoped),
      busy: scoped.filter(isDeviceBusy).length,
      quarantined: scoped.filter(isDeviceQuarantined).length,
    },
    hosts: sections.map(({ machine }) => machine.machine),
    filterCount,
  };
}
