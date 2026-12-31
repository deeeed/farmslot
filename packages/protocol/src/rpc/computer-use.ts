import type {
  ComputerUseDriverPin,
  ComputerUseEvidence,
  ComputerUsePolicy,
  ComputerUseProfile,
  ComputerUseTool,
  NodeComputerUseHealth,
} from '../contracts/computer-use.js';

import { Methods } from './registry.js';

export const ComputerUseMethods = {
  install: Methods.COMPUTER_USE_INSTALL,
  approve: Methods.COMPUTER_USE_APPROVE,
  revoke: Methods.COMPUTER_USE_REVOKE,
} as const;

/** Install the pinned driver on a machine, using a slot whose project declares `computer_use`. */
export interface ComputerUseInstallParams {
  slotId: string;
}

export interface ComputerUseInstallResult {
  machine: string;
  health: NodeComputerUseHealth;
}

/** A person allows one run to use an `attended` machine, once. */
export interface ComputerUseApproveParams {
  runId: string;
  machine: string;
}

export interface ComputerUseApproveResult {
  runId: string;
  machine: string;
  expiresAt: string;
}

/** Stop the driver on a machine now, with or without a lease record. */
export interface ComputerUseRevokeParams {
  machine: string;
}

export interface ComputerUseRevokeResult {
  machine: string;
  /** Whether a driver was running. */
  stopped: boolean;
  releasedLeaseIds: string[];
  /** Leases whose record could not be released after the driver stopped. */
  failures: string[];
}

// ─── Gateway → node (node-subject connections only) ───

export const NODE_COMPUTER_USE_METHODS = {
  probe: 'node.computerUse.probe',
  install: 'node.computerUse.install',
  start: 'node.computerUse.start',
  status: 'node.computerUse.status',
  stop: 'node.computerUse.stop',
} as const;

/** Node → gateway: the node ended a lease or its readiness changed. */
export const NODE_COMPUTER_USE_CHANGED = 'node.computerUse.changed';

export interface NodeComputerUseProbeParams {
  pin: ComputerUseDriverPin;
  policy: ComputerUsePolicy;
}

export interface NodeComputerUseInstallParams extends NodeComputerUseProbeParams {
  /** The node support directory that carries `scripts/computer-use`. */
  supportDir: string;
}

export interface NodeComputerUseStartParams extends NodeComputerUseProbeParams {
  runId: string;
  slotId: string;
  /** The slot checkout: executables must be inside it, and only recipes run there may call. */
  slotRepo: string;
  profile: ComputerUseProfile;
}

export interface NodeComputerUseSlotParams {
  /** Absent on stop: end whatever lease holds the machine (emergency revoke). */
  slotId?: string;
}

export interface NodeComputerUseStopResult {
  stopped: boolean;
  health?: NodeComputerUseHealth;
}

export interface NodeComputerUseChangedPayload {
  machine: string;
  health: NodeComputerUseHealth;
}

// ─── Recipe → node broker (local Unix socket, only while a lease is held) ───

export type ComputerUseBrokerRequest =
  | { op: 'status'; credential: string }
  | {
      op: 'call';
      credential: string;
      tool: ComputerUseTool;
      args: Record<string, unknown>;
      /** Identifies the element in the proof file; never a label or typed text. */
      element?: { automationId?: string; role?: string };
    };

export interface ComputerUseBrokerStatus {
  leaseId: string;
  expiresAt: string;
  allowedTools: ComputerUseTool[];
}

export type ComputerUseBrokerReply =
  | { ok: true; status: ComputerUseBrokerStatus }
  | {
      ok: true;
      result: Record<string, unknown>;
      /** Base64 PNG, when the call asked for a screenshot. */
      screenshot?: string;
      evidence: ComputerUseEvidence;
    }
  | { ok: false; code: string; message: string; evidence?: ComputerUseEvidence };

/** Where the node service listens for recipes while a lease is held, one per macOS user. */
export function computerUseRuntimeDir(uid: number): string {
  return `/tmp/farmslot-computer-use-${uid}`;
}
export const COMPUTER_USE_BROKER_SOCKET = 'broker.sock';
/**
 * The secret of the current lease, in the git directory of the leased checkout. Every broker
 * request carries it, so a recipe of another checkout or of an earlier lease is refused.
 */
export const COMPUTER_USE_CREDENTIAL_FILE = 'farmslot-computer-use.key';
