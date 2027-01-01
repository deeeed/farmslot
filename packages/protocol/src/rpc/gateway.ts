// rpc/gateway.ts — gateway self-status: package version + update freshness.
//
// Farmslot ships as a git clone updated via `farmslot update` (fetch + reset to
// origin's default branch). There is no semver release stream, so "a new version
// is available" is expressed as the local HEAD being behind origin/<branch>.

import type { NodeDeployParams } from './nodes.js';
import type { UpstreamObservation } from './resource-observers.js';

/** Lightweight authenticated liveness response with no filesystem or network I/O. */
export interface GatewayPingResult {
  ok: true;
  serverTimeMs: number;
}

export interface GatewayStatusParams {
  /** Force a fresh `git fetch` instead of returning the cached freshness snapshot. */
  refresh?: boolean;
}

export interface GatewayUpdateParams {
  localSha: string;
  targetSha: string;
}

export interface CheckoutUpdateOperation extends GatewayUpdateParams {
  id: string;
  phase: 'running' | 'complete' | 'error';
  message: string;
  updatedAt: string;
  pid?: number;
  desktopRebuildRequired?: boolean;
  gatewayRestartRequired?: boolean;
}

export interface GatewayUpdateStatus {
  /** Gateway-owned source checkout, which may be on a remote machine. */
  checkoutPath?: string;
  operation?: CheckoutUpdateOperation;
  canUpdate?: boolean;
  /** True when the local clone is behind the tracked remote branch (commitsBehind > 0). */
  updateAvailable: boolean;
  /** Commits the local HEAD is behind origin/<branch>. */
  commitsBehind: number;
  /** Commits the local HEAD is ahead of origin/<branch> (local edits / detached work). */
  commitsAhead: number;
  /** Remote default branch the freshness check compares against. */
  branch: string;
  /** Short SHA of the local HEAD, or '' if it could not be read. */
  localSha: string;
  /** Short SHA of origin/<branch>, or null when the remote ref is unknown. */
  remoteSha: string | null;
  /** ISO timestamp of the last successful `git fetch`, or null if it never succeeded. */
  lastChecked: string | null;
  /** Command the operator runs to update (e.g. `farmslot update`). */
  updateCommand: string;
  /** Set when the freshness check could not complete (offline, not a git checkout, …). */
  error: string | null;
}

export interface GatewayReleaseNotes {
  version: string;
  date?: string | null;
  items: string[];
}

/** One socket the gateway serves, or is waiting to open. */
export interface GatewayListener {
  host: string;
  port: number;
  /** wss:// when true, ws:// when false. */
  tls: boolean;
  /** Who can reach it: this machine, one interface's network, or every interface. */
  scope: 'loopback' | 'interface' | 'all';
  /** `waiting`: this machine does not have `host` yet; the gateway keeps retrying. */
  state: 'listening' | 'waiting';
}

/** How the gateway process is bound — relevant for LAN/Tailscale Companion pairing. */
export interface GatewayListenInfo {
  /** Normalized bind host (`0.0.0.0` when all interfaces). */
  host: string;
  port: number;
  /** False when bound to loopback only — QR LAN URLs will not reach phones on the network. */
  remotePairingAllowed: boolean;
  /** Bound wss:// port, present only once the TLS listener is actually listening. */
  tlsPort?: number;
  /** Hosts the TLS listener's unexpired certs cover; wss:// URLs are advertised only for these. */
  tlsCertSans?: TlsCertSans;
  /** Every socket, ws:// first; absent on older gateways and before the gateway binds. */
  listeners?: GatewayListener[];
}

/** DNS and IP Subject Alternative Names a TLS certificate (or cert set) covers. */
export interface TlsCertSans {
  dnsNames: string[];
  ipAddresses: string[];
}

/** One GraphQL caller in the rolling hour window. */
export interface GitHubQuerySpendCaller {
  caller: string;
  cost: number;
  queries: number;
}

/** Rolling-hour GraphQL spend for the gateway's GitHub credentials. */
export interface GitHubQuerySpendSnapshot {
  remaining: number | null;
  resetAt: string | null;
  hourCost: number;
  hourQueries: number;
  callers: GitHubQuerySpendCaller[];
}

/** Public capability summary for opt-in gateway compressed voice dictation (never includes secrets/URLs). */
export interface GatewayVoiceSttCapability {
  enabled: boolean;
  maxDurationSec: number;
  maxBytes: number;
  acceptedMimeTypes: string[];
  provider?: string;
  /** Name of the speech model, for display. Never a path, an address or a credential. */
  model?: string;
}

/** Response payload returned by `POST /api/voice/transcribe`. */
export interface VoiceTranscribeResult {
  text: string;
  language?: string;
  durationMs?: number;
  latencyMs: number;
  provider: string;
  model?: string;
}

export interface GatewayStatusResult {
  /** Last successful remote source observation, retained separately from this RPC's read time. */
  observation?: UpstreamObservation;
  /** `@farmslot/gateway` package version. */
  version: string;
  update: GatewayUpdateStatus;
  /** Operator-facing notes from the latest gateway release cut, when present. */
  releaseNotes?: GatewayReleaseNotes;
  /** Current gateway listen/bind address for remote pairing diagnostics. */
  listen?: GatewayListenInfo;
  capabilities?: {
    experimentalWorkerHistory?: boolean;
  };
  /** Opt-in gateway compressed voice dictation capability summary (disabled by default). */
  voiceStt?: GatewayVoiceSttCapability;
  /** Rolling-hour GraphQL point spend by caller. */
  githubQuerySpend?: GitHubQuerySpendSnapshot;
}

export type GatewayDoctorSectionId =
  | 'gateway'
  | 'workspace'
  | 'readiness'
  | 'capture'
  | 'browser'
  | 'simulator'
  | 'android'
  | 'node-parity'
  | 'setup';

export interface GatewayDoctorSectionDefinition {
  id: GatewayDoctorSectionId;
  label: string;
  description: string;
}

export interface GatewayDoctorParams {
  /**
   * Omit or set true to run the requested doctor sections.
   * Set false to return the gateway-owned section catalog without running checks.
   * Useful for progressive UIs that need to render the report skeleton before
   * requesting section results.
   */
  run?: boolean;
  /** Run only one doctor section. Omit sectionId/sectionIds to run every section. */
  sectionId?: GatewayDoctorSectionId;
  /** Run multiple specific sections in gateway-defined order. */
  sectionIds?: GatewayDoctorSectionId[];
}

export interface GatewayDoctorCheck {
  id: string;
  label: string;
  ok: boolean;
  warn?: boolean;
  detail: string;
  hint?: string;
  /** `node-parity` only: one entry per node the check fails on. */
  fixes?: NodeParityFix[];
  /** `setup` only: the interactive sign-in that clears the check. */
  signIn?: GatewayDoctorSignIn;
}

/** A sign-in command a person finishes in a terminal on the gateway's machine. */
export interface GatewayDoctorSignIn {
  command: string;
  /** What to type in that command's own prompt once it runs, such as `/login`. */
  next?: string;
  /** The connected node on that machine; absent while a client can open no terminal there. */
  machine?: string;
}

/**
 * A `node-parity` repair a client may run without an operator reading it first. Clients build
 * commands from these fields only, never from `hint`, and check `nodeParityActionRefusal` first.
 */
export type NodeParityFixAction =
  | {
      /** Copy a home-relative file between nodes; a secret's content is never shown. */
      kind: 'copy-file';
      machine: string;
      sourceHost: string;
      targetHost: string;
      relativePath: string;
      secret: boolean;
    }
  | { kind: 'corepack-enable'; machine: string; targetHost: string; binDir: string }
  | {
      kind: 'skills-sync';
      machine: string;
      targetHost: string;
      skillsDir: string;
      baselineHost: string;
      baselineDir: string;
      sha: string;
      /** The target has no checkout: clone the baseline's instead of moving to `sha`. */
      clone: boolean;
    }
  | { kind: 'node-deploy'; machine: string; instance: NonNullable<NodeDeployParams['instance']> };

/** What one node needs to pass a parity check. */
export type NodeParityFix = {
  machine: string;
  detail: string;
  /** The command or step for an operator; display only. */
  hint: string;
} & ({ action: NodeParityFixAction } | { manualReason: string });

const NODE_MACHINE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const NODE_SSH_HOST = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]*@)?[A-Za-z0-9][A-Za-z0-9._-]*$/;
const HOME_RELATIVE_FILE = /^[A-Za-z0-9._][A-Za-z0-9._-]*(?:\/[A-Za-z0-9._-]+)+$/;
const COMMIT_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

const hasDotSegment = (value: string) =>
  value.split('/').some((part) => part === '.' || part === '..');
/** A directory on a node: absolute or under `~/`, with no way back out of it. */
const isNodeDirectory = (value: string) =>
  /^(?:~?\/)[^\p{Cc}]+$/u.test(value) && !hasDotSegment(value);

/** Why an action must not run, or null when every field is safe to build a command from. */
export function nodeParityActionRefusal(action: NodeParityFixAction): string | null {
  if (!NODE_MACHINE.test(action.machine)) return 'unsafe machine name';
  switch (action.kind) {
    case 'copy-file':
      if (![action.sourceHost, action.targetHost].every((host) => NODE_SSH_HOST.test(host)))
        return 'unsafe SSH host';
      if (!HOME_RELATIVE_FILE.test(action.relativePath) || hasDotSegment(action.relativePath))
        return 'file path is not a plain path under the home directory';
      return null;
    case 'corepack-enable':
      if (!NODE_SSH_HOST.test(action.targetHost)) return 'unsafe SSH host';
      return isNodeDirectory(action.binDir) ? null : 'unsafe Node bin directory';
    case 'skills-sync':
      if (![action.baselineHost, action.targetHost].every((host) => NODE_SSH_HOST.test(host)))
        return 'unsafe SSH host';
      if (![action.skillsDir, action.baselineDir].every(isNodeDirectory))
        return 'unsafe Skills directory';
      return COMMIT_SHA.test(action.sha) ? null : 'unsafe Skills commit';
    case 'node-deploy':
      return ['dev', 'prod'].includes(action.instance) ? null : 'unknown node instance';
    default:
      return 'unknown action; update this client';
  }
}

export interface GatewayDoctorSection {
  id: GatewayDoctorSectionId;
  label: string;
  /** `node-parity` only: every connected node the section covers. */
  machines?: string[];
  checks: GatewayDoctorCheck[];
}

export type GatewayDoctorSectionStatus = 'pending' | 'running' | 'complete' | 'error';

/**
 * Progressive doctor section state shared by gateway-aware clients.
 *
 * The gateway owns section identity, labels, and report payloads. Clients may
 * update `status`, `error`, and `checkedAt` while requesting sections
 * incrementally, but should not invent a parallel section model.
 */
export interface GatewayDoctorSectionReport extends GatewayDoctorSectionDefinition {
  status: GatewayDoctorSectionStatus;
  section: GatewayDoctorSection | null;
  error: string;
  checkedAt: string | null;
}

export interface GatewayDoctorResult {
  generatedAt: string;
  availableSections: GatewayDoctorSectionDefinition[];
  requestedSectionIds: GatewayDoctorSectionId[];
  summary: {
    ok: number;
    warn: number;
    fail: number;
  };
  sections: GatewayDoctorSection[];
  identityState?:
    | 'solo-mode'
    | 'never-latched-non-loopback'
    | 'activated-with-admin'
    | 'activated-without-admin';
}
