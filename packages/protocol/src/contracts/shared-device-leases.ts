/**
 * ADR-080 Part B (Lean V1): shared simulators and dedicated test phones.
 *
 * Several workspace slots may reference one dedicated device through a pool
 * `shared_resources` entry. The physical device is arbitrated as one claim,
 * borrowed one validation window at a time, and every foreign handoff runs a
 * host-verified isolation policy before the next borrower may launch.
 */
import type { RuntimeCapabilityLeaseOwner } from './runtime-capabilities.js';

/** Device classes Lean V1 can isolate with a trusted host adapter. */
export const SHARED_DEVICE_CLASSES = ['ios-simulator', 'android-serial', 'android-avd'] as const;
export type SharedDeviceClass = (typeof SHARED_DEVICE_CLASSES)[number];

export function isSharedDeviceClass(value: unknown): value is SharedDeviceClass {
  return SHARED_DEVICE_CLASSES.includes(value as SharedDeviceClass);
}

/** Identity keys a shared entry may declare. They reach hook variables under these names. */
export const SHARED_DEVICE_IDENTITY_KEYS = ['simulator', 'udid', 'adb_serial', 'avd'] as const;
export type SharedDeviceIdentityKey = (typeof SHARED_DEVICE_IDENTITY_KEYS)[number];

/** `pool/<machine>.json` `shared_resources.<id>`. */
export interface SharedResourceConfig {
  identity: Partial<Record<SharedDeviceIdentityKey, string>>;
  meta: {
    kind: 'simulator' | 'emulator' | 'device';
    platform: 'ios' | 'android';
    dedicated: boolean;
  };
  /** Names a project `isolation_policies` entry. */
  isolation: string;
}

/** A slot's resolved reference to one shared device. */
export interface SlotSharedDevice {
  /** The slot resource key that carried `$shared`. */
  resourceId: string;
  sharedId: string;
  deviceClass: SharedDeviceClass;
  /** `device:<machine>:<class>:<identity>`, the arbitration key. */
  physicalId: string;
  identity: Partial<Record<SharedDeviceIdentityKey, string>>;
  isolation: string;
}

/** The physical claim identity. Aliases never arbitrate; the device does. */
export function sharedDevicePhysicalId(
  machine: string,
  deviceClass: SharedDeviceClass,
  identity: string,
): string {
  return `device:${machine}:${deviceClass}:${identity}`;
}

/** Typed refusal codes surfaced by config load, admission, guards and parking. */
export type SharedDeviceRefusalCode =
  | 'dedicated-device-required'
  | 'unsupported-resource-class'
  | 'invalid-isolation-policy'
  | 'shared-identity-duplicate'
  | 'shared-platform-mismatch'
  | 'shared-port-collision'
  | 'hold-and-wait-refused'
  | 'shared-resource-held-elsewhere'
  | 'stale-epoch'
  | 'resource-quarantined'
  | 'run-parking'
  | 'authority-refused'
  | 'shared-action-copy-refused'
  | 'shared-target-unresolved';

export class SharedDeviceRefusal extends Error {
  constructor(
    readonly code: SharedDeviceRefusalCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'SharedDeviceRefusal';
  }
}

// ─── Isolation policy (B5.1, Lean V1 dedicated classes) ───

export type IsolationOutgoingStep =
  | { step: 'clear-app-data' | 'uninstall-app'; bundleIds: string[] }
  | { step: 'remove-port-mappings' }
  | { step: 'reset-keychain' | 'erase-device' };

export type IsolationPostcondition =
  | { check: 'apps-absent'; bundleIds: string[] }
  | { check: 'stores-empty' | 'no-lease-port-mappings' | 'device-healthy' }
  | { check: 'slot-action'; actionId: string; verdict: 'isolation-receipt-v1' };

export type IsolationIncomingCheck =
  | { check: 'trusted-preflight' | 'marker-absent' | 'marker-written' }
  | { check: 'endpoint-bound'; expect: 'borrower-metro-port' };

export interface RuntimeCapabilityIsolationPolicy {
  id: string;
  requiresDedicated: boolean;
  /** Explicit opt-in for `reset-keychain` / `erase-device`. */
  allowDeviceWipe?: boolean;
  outgoing: IsolationOutgoingStep[];
  postconditions: IsolationPostcondition[];
  incoming: IsolationIncomingCheck[];
}

export type IsolationCheckResult = 'pass' | 'fail' | 'inconclusive';

/** What a receipt is about. Every field must equal the gateway-computed binding. */
export interface IsolationBinding {
  physicalId: string;
  /** The handoff epoch of this leg. */
  epoch: number;
  windowId: string;
  leg: 'outgoing' | 'incoming';
  policyId: string;
  policyDigest: string;
}

export interface IsolationReceiptV1 extends IsolationBinding {
  version: 1;
  checks: Record<string, IsolationCheckResult>;
}

export const ISOLATION_BINDING_FIELDS = [
  'physicalId',
  'epoch',
  'windowId',
  'leg',
  'policyId',
  'policyDigest',
] as const satisfies readonly (keyof IsolationBinding)[];

// ─── Authority (B3.1) ───

export type RuntimeCapabilityLeaseAuthority =
  | { kind: 'principal'; principalId: string; principalGeneration: number }
  /** Adopted from a pre-v2 store. Refused for every non-admin mutation, by kind. */
  | { kind: 'legacy-unattributed'; adoptedAt: string };

/**
 * Canonical decimal encoding of `Principal.generation` for ADR-081's
 * string-valued authority. Only a nonnegative safe integer is encodable.
 */
export function canonicalPrincipalGeneration(generation: number | undefined): string {
  const value = generation ?? 0;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`principal generation must be a nonnegative safe integer: ${value}`);
  }
  return String(value);
}

/** Exact comparison against the canonical encoding; a supplied string is never coerced. */
export function principalGenerationMatches(supplied: string, current: number | undefined): boolean {
  return supplied === canonicalPrincipalGeneration(current);
}

// ─── Windows and handoffs (B3.3, B5.2) ───

export type SharedDeviceWindowState =
  | 'reserved'
  | 'installing'
  | 'ready'
  | 'closing'
  | 'closed'
  | 'quarantined';

/** One borrower's use of ONE shared device. Lean V1 never grows a window. */
export interface RuntimeCapabilityWindow {
  id: string;
  owner: RuntimeCapabilityLeaseOwner;
  /** Execution context: the real workspace slot whose hooks and ports apply. */
  slotId: string;
  slotEpoch: number;
  physicalId: string;
  sharedId: string;
  deviceClass: SharedDeviceClass;
  policyId: string;
  /** Provider leases this window owns; closing the window releases them. */
  leaseIds: string[];
  state: SharedDeviceWindowState;
  authority: RuntimeCapabilityLeaseAuthority;
  /** The handoff epoch the window was admitted at. */
  handoffEpoch: number;
  /** Borrower Metro port the incoming `endpoint-bound` check expects. */
  metroPort?: number;
  openedAt: string;
  updatedAt: string;
  closedAt?: string;
  closeReason?: string;
}

export interface IsolationLeg {
  binding: IsolationBinding;
  /** Steps whose effects completed, persisted before the next one starts. */
  completedSteps: string[];
  /** Step started but not yet confirmed; a restart with this set reconciles or quarantines. */
  inFlightStep?: string;
  receipt?: IsolationReceiptV1 & { at: string };
}

export type SharedDeviceHandoffState = 'outgoing' | 'clean' | 'incoming' | 'ready' | 'quarantined';

export interface RuntimeCapabilityHandoff {
  id: string;
  physicalId: string;
  /** The handoff epoch; monotonic per physical device. */
  epoch: number;
  fromWindowId?: string;
  toWindowId?: string;
  outgoing?: IsolationLeg;
  incoming?: IsolationLeg;
  state: SharedDeviceHandoffState;
  quarantine?: { reason: string; at: string; negativeControl?: boolean };
  updatedAt: string;
}

/** Binding ADR-081 consumes for a `ready` window. Generation is canonical decimal. */
export interface SharedDeviceControlBinding {
  slotId: string;
  slotEpoch: number;
  windowId: string;
  state: 'ready';
  physicalId: string;
  principalId: string;
  principalGeneration: string;
  handoffEpoch: number;
}

/** A window as one principal may read it. Foreign owners are reduced to a label. */
export type SharedDeviceWindowView =
  | (RuntimeCapabilityWindow & { redacted?: false })
  | {
      redacted: true;
      kind: 'run';
      label: 'another principal';
      physicalId: string;
      state: SharedDeviceWindowState;
    };
