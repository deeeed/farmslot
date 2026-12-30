/**
 * ADR-081 §4: interactive device control. One gateway-built target binds video,
 * input and tools; nothing resolves a device on its own from pool defaults or
 * window titles.
 */
import type { DeviceInventoryPlatform, DeviceInventorySource } from './device-inventory.js';

export const DEVICE_CONTROL_REFUSAL_CODES = [
  'NON_DEDICATED_CONTROL_REFUSED',
  'CONTROL_WINDOW_REQUIRED',
  'CONTROL_AUTHORITY_REFUSED',
  'STALE_CONTROL_EPOCH',
  'STALE_DEVICE_GENERATION',
  'DEVICE_FENCED_FOR_HUMAN',
  'DEVICE_QUARANTINED',
  'TAKEOVER_QUIESCE_FAILED',
  'GEOMETRY_UNTRUSTED',
  'CONTROL_NOT_HELD',
  'INPUT_UNAVAILABLE',
  'INPUT_INVALID',
  'TOOL_UNSUPPORTED',
  'SEALED_ARTIFACT_REQUIRED',
  'AMBIGUOUS_SIMULATOR_WINDOW',
  'DEVICE_IN_USE',
] as const;
export type DeviceControlRefusalCode = (typeof DEVICE_CONTROL_REFUSAL_CODES)[number];

export interface DeviceControlRefusalDetails {
  /**
   * `GEOMETRY_UNTRUSTED` only: why the picture does not match the device screen, as capture-helper
   * or the node named it, such as `accessibility_not_trusted`. Absent from an older node.
   */
  untrustedReason?: string;
}

/** `details` travels as the error details of a response frame. */
export class DeviceControlRefusal extends Error {
  constructor(
    readonly code: DeviceControlRefusalCode,
    message: string,
    readonly details?: DeviceControlRefusalDetails,
  ) {
    super(`${code}: ${message}`);
    this.name = 'DeviceControlRefusal';
  }
}

/** The details of a refusal read back from an error that crossed a socket; undefined when none. */
export function deviceControlRefusalDetails(
  error: unknown,
): DeviceControlRefusalDetails | undefined {
  const details = error instanceof Error && 'details' in error ? error.details : undefined;
  if (typeof details !== 'object' || details === null || !('untrustedReason' in details)) return;
  const { untrustedReason } = details;
  return typeof untrustedReason === 'string' && untrustedReason ? { untrustedReason } : undefined;
}

/** The capture-helper code for a missing macOS Accessibility grant, in its doctor and its streams. */
export const ACCESSIBILITY_NOT_TRUSTED = 'accessibility_not_trusted';

export interface DeviceIdentity {
  key: 'udid' | 'simulator' | 'adb_serial';
  value: string;
}

/** What a control session is bound to. Every field is gateway-derived. */
export interface CanonicalDeviceTarget {
  machine: string;
  platform: DeviceInventoryPlatform;
  /** `device:<machine>:<class>:<identity>`, the arbitration key. */
  physicalId: string;
  deviceIdentity: DeviceIdentity;
  slotId: string;
  slotEpoch: number;
  resourceId: string;
  /** True for a `$shared` device: the window fields below are then mandatory. */
  shared: boolean;
  windowId?: string;
  /** 0 for a device only its own slot configures. */
  handoffEpoch: number;
  /** Canonical decimal generation (ADR-080 §B3.1). */
  authority: { principalId: string; principalGeneration: string };
}

export type DeviceInputCapability = 'ready' | 'blocked-oem-security' | 'unverified';

/** Durable record on the window while a person holds the device. */
export interface DeviceControlOverride {
  controlId: string;
  principalId: string;
  principalGeneration: string;
  /** Absent in solo mode, which has no credentials. */
  credentialId?: string;
  takenAt: string;
  reason: string;
  handoffEpoch: number;
  fence: 'fencing' | 'held';
}

/**
 * A person touched the device while this run owned it. Machine-only proofs of
 * the run need a full replay started after `endedAt` (and, for a shared device,
 * in another window than `windowId`). Never removed; once ended, only
 * `reisolatedAt` is added.
 */
export interface HumanIntervention {
  id: string;
  slotId: string;
  physicalId: string;
  windowId?: string;
  handoffEpoch: number;
  principalId: string;
  principalGeneration: string;
  reason: string;
  startedAt: string;
  /** Absent while control is held; a gateway restart closes it at recovery. */
  endedAt?: string;
  /** When a later window of this run on the same shared device sealed its incoming receipt. */
  reisolatedAt?: string;
}

/** The caller's live control session, returned only to the session that took it. */
export interface DeviceControlSession {
  controlId: string;
  target: CanonicalDeviceTarget;
  inputCapability: DeviceInputCapability;
  /** Why input is not ready, for the operator. */
  inputDetail?: string;
  takenAt: string;
}

// ─── Input ───

export type DeviceTouchPhase = 'down' | 'move' | 'up' | 'cancel';
export const DEVICE_NAMED_KEYS = [
  'enter',
  'backspace',
  'tab',
  'escape',
  'left',
  'right',
  'up',
  'down',
  'home',
  'back',
  'app-switch',
  'lock',
] as const;
export type DeviceNamedKey = (typeof DEVICE_NAMED_KEYS)[number];

/** `u`/`v` are fractions of the displayed video in [0, 1); the node maps them to device units. */
export type DeviceInputEvent =
  | { type: 'touch'; phase: DeviceTouchPhase; pointerId: number; u: number; v: number }
  | { type: 'scroll'; u: number; v: number; dx: number; dy: number }
  | { type: 'key'; key: DeviceNamedKey }
  | { type: 'text'; text: string };

export const DEVICE_INPUT_TEXT_MAX = 300;

// ─── Tools ───

export type DeviceOrientation =
  | 'portrait'
  | 'portrait-upside-down'
  | 'landscape-left'
  | 'landscape-right';
export const DEVICE_PERMISSION_SERVICES = [
  'camera',
  'microphone',
  'photos',
  'location',
  'contacts',
  'calendar',
  'notifications',
] as const;
export type DevicePermissionService = (typeof DEVICE_PERMISSION_SERVICES)[number];

export type DeviceUiToolAction =
  | { tool: 'dark-mode'; enabled: boolean }
  | { tool: 'rotate'; orientation: DeviceOrientation }
  | { tool: 'shake' }
  /** Echoed only redacted: scheme and host, never path or query. */
  | { tool: 'deep-link'; url: string }
  | { tool: 'mock-location'; lat: number; lon: number }
  | { tool: 'permissions'; op: 'grant' | 'revoke'; service: DevicePermissionService; appId: string }
  | { tool: 'screenshot' };

/** A build pinned by content. The node copies, hashes and installs the sealed copy. */
export interface PinnedDeviceArtifact {
  /** Absolute path on the device's machine. */
  path: string;
  /** Lowercase hex. A `.app` directory is hashed as its sorted file manifest. */
  sha256: string;
}

export type DeviceHostToolAction =
  | { tool: 'boot' }
  | { tool: 'shutdown' }
  | { tool: 'install-build'; path: string; sha256?: string };

export interface DeviceToolResult {
  ok: boolean;
  /** Operator text; a deep link appears redacted. */
  detail?: string;
  /** `screenshot` only: base64 PNG. */
  image?: { data: string; width: number; height: number };
}

// ─── Fleet projection ───

export type FleetDeviceHolder =
  | { redacted: true; label: 'another principal' }
  | { redacted?: false; label: string; runId: string; slotId: string };

export interface FleetDeviceLease {
  state: 'reserved' | 'installing' | 'ready' | 'closing' | 'quarantined';
  since: string;
  holder: FleetDeviceHolder;
  waiters: number;
  /** Shown to a principal who may see the holder; otherwise a generic reason. */
  quarantineReason?: string;
}

/** One physical device, whatever number of tools or slots name it. */
export interface FleetDevice {
  /** `<machine>:<canonicalId>`; the `deviceFocus` URL value. */
  id: string;
  machine: string;
  platform: DeviceInventoryPlatform;
  canonicalId: string;
  name: string;
  /** The tool's own word, unchanged; null when no tool reported it. */
  state: string | null;
  running: boolean;
  /** Slots that can stream or control this device, with the resource that names it. */
  slots: Array<{ slotId: string; resourceId: string }>;
  /** How to stream and control a device no slot configures; absent when it cannot be addressed. */
  direct?: { slotId: string; resourceId: string };
  /** Unfinished runs and working agents on its slots. Absent from a gateway that does not say. */
  activeRuns?: FleetDeviceHolder[];
  shared?: { sharedId: string; physicalId: string; dedicated: boolean };
  lease?: FleetDeviceLease;
  /** Present while a person holds interactive control. */
  control?: { label: string; mine: boolean; takenAt: string };
}

export interface FleetDeviceMachine {
  machine: string;
  online: boolean;
  collectedAt: string | null;
  sources: DeviceInventorySource[];
  /** Why this machine's devices may be missing. */
  detail?: string;
}

// ─── Coordinate mapping (pure, shared by every client and the node) ───

/**
 * Pointer position to a fraction of the video shown with `object-fit: contain`.
 * Null when the pointer is on a letterbox bar: never clamped onto the edge.
 */
export function pointerToVideoFraction(input: {
  clientX: number;
  clientY: number;
  box: { left: number; top: number; width: number; height: number };
  videoWidth: number;
  videoHeight: number;
}): { u: number; v: number } | null {
  const { box, videoWidth, videoHeight } = input;
  if (!(box.width > 0 && box.height > 0 && videoWidth > 0 && videoHeight > 0)) return null;
  const scale = Math.min(box.width / videoWidth, box.height / videoHeight);
  const width = videoWidth * scale;
  const height = videoHeight * scale;
  const u = (input.clientX - box.left - (box.width - width) / 2) / width;
  const v = (input.clientY - box.top - (box.height - height) / 2) / height;
  return u >= 0 && u < 1 && v >= 0 && v < 1 ? { u, v } : null;
}

/** Fraction to an index in [0, size - 1]; never emits `size`. */
export function fractionToIndex(fraction: number, size: number): number {
  return Math.min(size - 1, Math.max(0, Math.floor(fraction * size)));
}

/** Scheme and host only: a deep link's path and query can carry secrets. */
export function redactDeepLink(url: string): string {
  const match = /^([a-z][a-z0-9+.-]*):(?:\/\/([^/?#@\s]*)(?=[/?#]|$))?/i.exec(url);
  if (!match) return '<redacted link>';
  return `${match[1]}:${match[2] ? `//${match[2]}` : ''}…`;
}
