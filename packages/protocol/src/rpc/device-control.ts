import type {
  DeviceControlSession,
  DeviceHostToolAction,
  DeviceIdentity,
  DeviceInputCapability,
  DeviceInputEvent,
  DeviceToolResult,
  DeviceUiToolAction,
  FleetDevice,
  FleetDeviceMachine,
  PinnedDeviceArtifact,
} from '../contracts/device-control.js';
import type { DeviceInventoryPlatform } from '../contracts/device-inventory.js';

import { Methods } from './registry.js';

export const DeviceMethods = {
  fleetInventory: Methods.DEVICE_INVENTORY_FLEET,
  takeOver: Methods.DEVICE_CONTROL_TAKE_OVER,
  release: Methods.DEVICE_CONTROL_RELEASE,
  input: Methods.DEVICE_INPUT,
  uiTool: Methods.DEVICE_TOOLS_UI,
  hostTool: Methods.DEVICE_TOOLS_HOST,
  retryClean: Methods.RUNTIME_CAPABILITY_RETRY_CLEAN,
} as const;

export interface DeviceInventoryFleetParams {
  machine?: string;
  /** Re-run the host tools instead of the short per-machine cache. */
  refresh?: boolean;
}

export interface DeviceInventoryFleetResult {
  devices: FleetDevice[];
  machines: FleetDeviceMachine[];
  generatedAt: string;
}

export interface DeviceControlTakeOverParams {
  slotId: string;
  resourceId: string;
  reason: string;
  /** The person was told no run uses the device: refuse with `DEVICE_IN_USE` if one does by now. */
  expectIdle?: boolean;
}

export interface DeviceControlTakeOverResult {
  session: DeviceControlSession;
  /** The run whose worker was quiesced and whose proofs are now human-tainted. */
  quiescedRunId?: string;
}

export interface DeviceControlReleaseParams {
  controlId: string;
}

export interface DeviceControlReleaseResult {
  ok: true;
  released: boolean;
}

/** Every packet restates its binding; any mismatch is refused, never re-targeted. */
export interface DeviceInputParams {
  controlId: string;
  physicalId: string;
  windowId?: string;
  handoffEpoch: number;
  /** From the last frame the client painted. */
  captureGeneration: number;
  geometryGeneration: number;
  event: DeviceInputEvent;
}

export interface DeviceInputResult {
  ok: true;
}

export interface DeviceToolsUiParams {
  slotId: string;
  resourceId: string;
  /** Required for every tool except `screenshot`. */
  controlId?: string;
  action: DeviceUiToolAction;
}

export interface DeviceToolsHostParams {
  controlId: string;
  action: DeviceHostToolAction;
}

export interface DeviceToolsHostResult extends DeviceToolResult {
  /** The caller's session as it is now: a boot or an install can change its input and epoch. */
  session?: DeviceControlSession;
}

export interface RuntimeCapabilityRetryCleanParams {
  /** Any slot that borrows the device; the quarantined window's slot is resolved from the store. */
  slotId: string;
  physicalId: string;
}

export interface RuntimeCapabilityRetryCleanResult {
  outcome: 'clean' | 'quarantined';
  /** Set when the device is still quarantined. */
  reason?: string;
}

/** Control was taken, released or revoked. Carries no token and no foreign identity. */
export interface DeviceControlChangedPayload {
  physicalId: string;
  slotId: string;
  resourceId: string;
  held: boolean;
  /** Set when control ended other than by its holder's release. */
  endedBy?: 'disconnect' | 'revoked' | 'stale-target' | 'node-lost';
}

// ─── Gateway → node (node-subject connections only) ───

export const NODE_DEVICE_METHODS = {
  start: 'device.interactive.start',
  input: 'device.interactive.input',
  stop: 'device.interactive.stop',
  tool: 'device.tool',
} as const;

export interface NodeDeviceStartParams {
  controlId: string;
  platform: DeviceInventoryPlatform;
  identity: DeviceIdentity;
}

export interface NodeDeviceStartResult {
  inputCapability: DeviceInputCapability;
  detail?: string;
}

export interface NodeDeviceInputParams {
  controlId: string;
  captureGeneration: number;
  geometryGeneration: number;
  event: DeviceInputEvent;
}

export interface NodeDeviceStopParams {
  controlId: string;
}

export interface NodeDeviceToolParams {
  platform: DeviceInventoryPlatform;
  identity: DeviceIdentity;
  action:
    | DeviceUiToolAction
    | { tool: 'boot' }
    | { tool: 'shutdown' }
    /** `artifact.sha256` is verified on the sealed copy before it is installed. */
    | { tool: 'install-build'; artifact: PinnedDeviceArtifact }
    /** Content digest of a build path, for a private device that sent no pin. */
    | { tool: 'digest-build'; path: string };
}

export type NodeDeviceToolResult = DeviceToolResult & { sha256?: string };
