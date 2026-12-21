import type { DiskAlertLevel } from '../fleet/disk-space.js';
import type { NodeFreshness } from '../node-freshness.js';
import { Events } from '../transport/events.js';

import type { DrainState } from './drain.js';

export const FLEET_HEALTH_UPDATED = Events.FLEET_HEALTH_UPDATED;

/** How many incidents a snapshot carries, newest first. */
export const FLEET_HEALTH_INCIDENT_LIMIT = 20;
/**
 * How long a client waits for `fleet.health.refresh`. The gateway answers within two parity runs of
 * at most a minute each: the one in progress and the next.
 */
export const FLEET_HEALTH_REFRESH_TIMEOUT_MS = 150_000;

export type FleetHealthSeverity = 'healthy' | 'warning' | 'degraded' | 'offline';

/**
 * `fast` reads what the gateway already holds (node registry, node metrics, its own state) every
 * minute. `parity` runs commands on the gateway host and every node, every five minutes;
 * a requested parity run also runs the capture-helper doctor.
 */
export type FleetHealthTier = 'fast' | 'parity';

export type FleetHealthCheckStatus = 'ok' | 'warn' | 'fail';

/** One `gateway.doctor` check, or a node's part of one. */
export interface FleetHealthCheck {
  id: string;
  label: string;
  status: FleetHealthCheckStatus;
  detail: string;
  /** The command or step for an operator; display only. */
  hint?: string;
}

export interface FleetHealthGateway {
  severity: FleetHealthSeverity;
  version: string;
  protocolVersion: string;
  buildSha?: string;
  builtAt?: string;
  uptimeSec: number;
  drain: DrainState;
  connectedNodes: number;
  /** Machines with a pool, a connected node or reported health. */
  totalNodes: number;
  checks: FleetHealthCheck[];
}

export interface FleetNodeBuild {
  buildSha?: string;
  builtAt?: string;
  protocolVersion?: string;
  runtimeVersion?: string;
  /** Absent while the node is not connected. */
  freshness?: NodeFreshness;
  freshnessReason?: string;
  /** Older than the gateway, or below its supported minimum. */
  behind: boolean;
  /** Set when `behind`. */
  updateCommand?: string;
}

export interface FleetNodeLoad {
  cpuPercent: number;
  memoryPercent: number;
  diskPercent: number;
  diskFreeBytes?: number;
  diskTotalBytes?: number;
  headroom: 'green' | 'yellow' | 'red';
  diskLevel: DiskAlertLevel;
  tcpSeverity?: 'ok' | 'warning' | 'critical' | 'unknown';
  collectedAt: string;
}

export interface FleetNodeCaptureHelper {
  /** `unknown` until a parity run reached the node. */
  status: FleetHealthCheckStatus | 'unknown';
  version?: string;
  detail?: string;
}

/** What the gateway knows about one machine; `nodeHealthReasons` turns it into a severity. */
export interface FleetNodeFacts {
  machine: string;
  /** The gateway reads its health, through the node or (gateway host only) by itself. */
  online: boolean;
  /** Its node service holds a gateway connection. */
  connected: boolean;
  connectedAt?: string;
  /** Seconds since the node connected. */
  uptimeSec?: number;
  draining: boolean;
  build: FleetNodeBuild;
  /** Absent until the node reported metrics on its current connection. */
  load?: FleetNodeLoad;
  captureHelper: FleetNodeCaptureHelper;
  /** Provider and worker CLIs. */
  cli: FleetHealthCheck[];
  /** The `node-parity` checks this node fails; empty when it matches the others. */
  parity: FleetHealthCheck[];
  /** When this node was last probed for parity. */
  parityCheckedAt?: string;
  /** Why the last parity probe could not read this node. */
  parityError?: string;
}

export interface FleetHealthReason {
  severity: Exclude<FleetHealthSeverity, 'healthy'>;
  text: string;
}

export interface FleetNodeHealth extends FleetNodeFacts {
  severity: FleetHealthSeverity;
  /** Why the node is not healthy, worst first. */
  reasons: FleetHealthReason[];
}

export type FleetHealthIncidentKind =
  | 'node-disconnected'
  | 'node-reconnected'
  | 'build-drift'
  | 'check-transition';

export interface FleetHealthIncident {
  id: string;
  at: string;
  kind: FleetHealthIncidentKind;
  severity: FleetHealthSeverity;
  /** Absent for a gateway check. */
  machine?: string;
  summary: string;
}

export interface FleetHealthSnapshot {
  /** Identifies the gateway process; `revision` is only comparable within one epoch. */
  epoch: string;
  revision: number;
  generatedAt: string;
  /** When each tier last completed; null before its first run. */
  checkedAt: Record<FleetHealthTier, string | null>;
  /** Evaluators the last run could not finish; what they reported before is kept. */
  errors: string[];
  gateway: FleetHealthGateway;
  nodes: FleetNodeHealth[];
  /** Newest first, at most FLEET_HEALTH_INCIDENT_LIMIT, since the gateway started. */
  incidents: FleetHealthIncident[];
}

/** `fleet.health.get`: the cached snapshot; it never runs a check. */
export interface FleetHealthGetResult {
  snapshot: FleetHealthSnapshot;
}

/** `fleet.health.refresh`: run a tier now and answer once it settled. */
export interface FleetHealthRefreshParams {
  /** `fast` when omitted; `parity` runs the fast tier too. */
  tier?: FleetHealthTier;
  /** Probe parity on this machine only; the other nodes keep their last answers. */
  machine?: string;
}

export type FleetHealthRefreshResult = FleetHealthGetResult;

/** `fleet.health.updated`: the snapshot changed in a way an operator would notice. */
export type FleetHealthUpdatedPayload = FleetHealthGetResult;
