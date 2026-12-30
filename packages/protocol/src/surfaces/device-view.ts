/**
 * Decisions every client makes the same way about a fleet device (ADR-081): who holds it, why it
 * cannot be shown or used right now, which one a link means, and what a tool form may send.
 * Pure. The gateway checks all of it again.
 */
import {
  ACCESSIBILITY_NOT_TRUSTED,
  DEVICE_PERMISSION_SERVICES,
  type DeviceControlSession,
  type DeviceHostToolAction,
  type DeviceUiToolAction,
  type FleetDevice,
} from '../contracts/device-control.js';

export interface DeviceSlotBinding {
  slotId: string;
  resourceId: string;
}

const IPHONE_UDID = /^([0-9a-f]{8}-[0-9a-f]{16}|[0-9a-f]{40})$/i;

/** An iPhone or iPad, not a simulator: their identifiers have different shapes. */
export const isPhysicalIos = (device: Pick<FleetDevice, 'platform' | 'canonicalId'>): boolean =>
  device.platform === 'ios' && IPHONE_UDID.test(device.canonicalId);

const STATE_TEXT: Readonly<Record<string, string>> = {
  Shutdown: 'Shut down',
  available: 'Available',
  disconnected: 'Not connected',
  unavailable: 'Offline',
  offline: 'Offline',
  unauthorized: 'Not authorized',
};

/** A phone is online or not; only a simulator or an emulator is something this fleet runs. */
export function deviceStateText(
  device: Pick<FleetDevice, 'platform' | 'canonicalId' | 'running' | 'state'>,
): string {
  const { platform, canonicalId, running, state } = device;
  const phone =
    isPhysicalIos(device) || (platform === 'android' && !/^emulator-\d+$/.test(canonicalId));
  if (running) return phone ? 'Online' : 'Running';
  return state === null ? 'Not detected' : (STATE_TEXT[state] ?? state);
}

/** Streamed and controlled by its own identity: no slot, run or fence is involved. */
export const isDeviceUnmanaged = (device: FleetDevice): boolean =>
  device.slots.length === 0 && device.direct !== undefined;

export const UNMANAGED_DEVICE_NOTICE =
  'Unmanaged device: no slot uses it, so no run is paused and nothing cleans it up afterwards.';

/**
 * Whether a take-over could stop a run or taint its proofs, so the person has to agree first.
 * A gateway that does not report runs leaves it unknown, and then they are asked.
 */
export const deviceNeedsTakeOverConsent = (device: FleetDevice): boolean =>
  device.lease !== undefined || device.activeRuns === undefined || device.activeRuns.length > 0;

/** A simulator `simctl` can start. */
export const isSimulatorOff = ({ platform, state }: FleetDevice): boolean =>
  platform === 'ios' && state === 'Shutdown';

/** It can be started right away: nothing uses it. */
export const canBootSimulator = (device: FleetDevice): boolean =>
  isSimulatorOff(device) &&
  deviceBinding(device) !== null &&
  deviceControlBlock(device) === null &&
  !deviceNeedsTakeOverConsent(device);

/** Its slots as one short label, and the runs on them by the name the caller may read. */
export function deviceSlotSummary(device: FleetDevice): { slots: string | null; runs: string[] } {
  const slotIds = [...new Set(device.slots.map(({ slotId }) => slotId))];
  const holder = device.lease?.holder;
  const held = holder && !holder.redacted ? holder.runId : undefined;
  const runs = (device.activeRuns ?? [])
    .filter((run) => run.redacted || run.runId === '' || run.runId !== held)
    .map((run) => (run.redacted ? run.label : `${run.label} · ${run.slotId}`));
  const slots = slotIds.length > 1 ? `${slotIds.length} slots` : (slotIds[0] ?? null);
  return { slots, runs: [...new Set(runs)] };
}

/** The holder's slot when it may be named, else the first slot, else the device itself. */
export function deviceBinding(device: FleetDevice): DeviceSlotBinding | null {
  const holder = device.lease?.holder;
  const holderSlot = holder && !holder.redacted ? holder.slotId : undefined;
  return (
    device.slots.find((slot) => slot.slotId === holderSlot) ??
    device.slots[0] ??
    device.direct ??
    null
  );
}

/** The run a take-over would pause, by the name its badge shows. */
export function deviceHolderRun(device: FleetDevice): string | null {
  const holder = device.lease?.holder ?? device.activeRuns?.find((run) => !run.redacted);
  return holder && !holder.redacted ? holder.label : null;
}

export const isDeviceQuarantined = (device: FleetDevice): boolean =>
  device.lease?.state === 'quarantined';

export const isDeviceForeignHeld = (device: FleetDevice): boolean =>
  device.lease?.holder.redacted === true && !isDeviceQuarantined(device);

export interface DeviceLeaseBadge {
  tone: 'idle' | 'run' | 'human' | 'foreign' | 'error';
  text: string;
}

export function deviceLeaseBadge(device: FleetDevice): DeviceLeaseBadge {
  if (isDeviceQuarantined(device)) return { tone: 'error', text: 'quarantined' };
  if (device.control)
    return {
      tone: 'human',
      text: device.control.mine ? 'you control it' : `controlled by ${device.control.label}`,
    };
  const lease = device.lease;
  if (!lease) {
    const run = device.activeRuns?.find(({ redacted }) => !redacted) ?? device.activeRuns?.[0];
    if (run) return { tone: run.redacted ? 'foreign' : 'run', text: run.label };
    return { tone: 'idle', text: isDeviceUnmanaged(device) ? 'unmanaged' : 'free' };
  }
  const state = lease.state === 'ready' ? '' : ` · ${lease.state}`;
  return {
    tone: lease.holder.redacted ? 'foreign' : 'run',
    text: `${lease.holder.label}${state}`,
  };
}

const PHYSICAL_IOS_BLOCK =
  'Live video and control work with simulators and Android devices, not with a physical iPhone or iPad.';

/** A run can be sent to a device no slot configures; it is that run's until it ends. */
const unboundReason = (device: FleetDevice): string =>
  device.activeRuns?.length
    ? 'A run uses this device now. It can be opened again when the run is done with it.'
    : 'No slot uses this device, and it has no address to use yet.';

/** Why Take control cannot even be asked for; null when the gateway should decide. */
export function deviceControlBlock(device: FleetDevice): string | null {
  if (isPhysicalIos(device)) return PHYSICAL_IOS_BLOCK;
  if (!deviceBinding(device)) return unboundReason(device);
  if (isDeviceQuarantined(device)) return 'Quarantined. Clean it first.';
  if (isDeviceForeignHeld(device)) return 'Held by another principal.';
  if (device.control)
    return device.control.mine
      ? 'You control it from another window.'
      : `Controlled by ${device.control.label}.`;
  if (device.shared && !device.shared.dedicated)
    return 'Not marked as dedicated to testing, so nobody can control it from here.';
  if (device.shared && device.lease?.state !== 'ready')
    return 'Shared device with no open run window. Start a run that uses it first.';
  return null;
}

/** Why there is no live picture; null when the feed should subscribe. */
export function deviceStreamBlock(device: FleetDevice): string | null {
  if (isPhysicalIos(device)) return PHYSICAL_IOS_BLOCK;
  if (!device.running) return `Not running${device.state ? ` (${device.state})` : ''}.`;
  if (!deviceBinding(device)) return unboundReason(device);
  if (isDeviceForeignHeld(device)) return 'In use by another principal. Its screen stays private.';
  return null;
}

/** Why a tap would not be sent although control is held. */
export function deviceInputBlock(
  session: DeviceControlSession,
  painted: { geometryTrusted: boolean } | null,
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

/**
 * What a person can do about an untrusted picture, given the reason and the words of a refusal.
 * The reason is always named: not every refusal repeats it in its words.
 */
export function untrustedGeometryText(reason: string | undefined, detail = ''): string {
  const named = !reason || detail.includes(reason);
  const note = named ? detail : [reason, detail].filter(Boolean).join(': ');
  const text =
    reason === ACCESSIBILITY_NOT_TRUSTED
      ? 'Input is off: macOS has not granted Accessibility to the Farmslot node service on this device’s machine. There, open System Settings → Privacy & Security → Accessibility, enable the node binary the service runs, then restart the service.'
      : 'The picture cannot be matched to the device screen, so a tap could land in the wrong place.';
  return note ? `${text} (${note})` : text;
}

/** The linked device, or the first one with a picture when the link names none. */
export function focusedDevice(
  devices: readonly FleetDevice[],
  focus: string,
): FleetDevice | undefined {
  if (focus) return devices.find((device) => device.id === focus);
  return (
    devices.find((device) => deviceStreamBlock(device) === null && !isDeviceQuarantined(device)) ??
    devices[0]
  );
}

/** `problem` is shown to the operator. */
export type ToolActionResult<T> = { action: T } | { problem: string };

export function installBuildAction(
  buildPath: string,
  buildSha256: string,
  /** A shared or an unmanaged device: no checkout vouches for the build. */
  mustPin: boolean,
): ToolActionResult<DeviceHostToolAction> {
  const path = buildPath.trim();
  const sha256 = buildSha256.trim().toLowerCase();
  if (!path.startsWith('/'))
    return { problem: 'Enter the absolute path of the build on the device machine.' };
  if (!sha256 && mustPin)
    return { problem: 'A shared or unmanaged device needs the SHA-256 of the build.' };
  if (sha256 && !/^[0-9a-f]{64}$/.test(sha256))
    return { problem: 'The SHA-256 must be 64 hexadecimal characters.' };
  return { action: { tool: 'install-build', path, ...(sha256 ? { sha256 } : {}) } };
}

export function deepLinkAction(link: string): ToolActionResult<DeviceUiToolAction> {
  const url = link.trim();
  return /^[a-z][a-z0-9+.-]*:\S+$/i.test(url)
    ? { action: { tool: 'deep-link', url } }
    : { problem: 'Enter a full link with its scheme, for example myapp://home.' };
}

export function permissionAction(
  op: 'grant' | 'revoke',
  wanted: string,
  app: string,
): ToolActionResult<DeviceUiToolAction> {
  const service = DEVICE_PERMISSION_SERVICES.find((name) => name === wanted.trim());
  const appId = app.trim();
  if (!service) return { problem: `Use one of: ${DEVICE_PERMISSION_SERVICES.join(', ')}.` };
  return /^[a-z][\w-]*(\.[\w-]+)+$/i.test(appId)
    ? { action: { tool: 'permissions', op, service, appId } }
    : { problem: 'Enter the app id, for example com.example.app.' };
}

function coordinate(text: string, limit: number): number | null {
  const value = text.trim() === '' ? Number.NaN : Number(text);
  return Number.isFinite(value) && Math.abs(value) <= limit ? value : null;
}

export function locationAction(
  latitude: string,
  longitude: string,
): ToolActionResult<DeviceUiToolAction> {
  const lat = coordinate(latitude, 90);
  const lon = coordinate(longitude, 180);
  return lat === null || lon === null
    ? { problem: 'Latitude is -90 to 90 and longitude is -180 to 180.' }
    : { action: { tool: 'mock-location', lat, lon } };
}
