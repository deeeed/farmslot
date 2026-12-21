// What Command Center and Companion both show about fleet health: severity rules, the pill, node
// filters and labels. Pure, and used by the gateway too, so every surface agrees on a severity.
import { DISK_GB, formatDiskBytes } from '../fleet/disk-space.js';
import { shortBuildSha } from '../node-freshness.js';
import type {
  FleetHealthCheck,
  FleetHealthCheckStatus,
  FleetHealthGateway,
  FleetHealthReason,
  FleetHealthSeverity,
  FleetHealthSnapshot,
  FleetNodeFacts,
  FleetNodeHealth,
  FleetNodeLoad,
} from '../rpc/fleet-health.js';

import { viewChoiceField, viewListField } from './view-state.js';

export type FleetHealthFilter = 'all' | 'degraded' | 'warnings' | 'healthy';

export const FLEET_HEALTH_FILTERS: ReadonlyArray<{ id: FleetHealthFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'degraded', label: 'Degraded' },
  { id: 'warnings', label: 'Warnings' },
  { id: 'healthy', label: 'Healthy' },
];

/** `#doctor` and Companion `/fleet-health`. */
export const FLEET_HEALTH_FILTER_FIELD = viewChoiceField<FleetHealthFilter>('healthFilter', 'all', [
  'all',
  'degraded',
  'warnings',
  'healthy',
]);
/** Machines whose card is expanded. */
export const FLEET_HEALTH_NODES_FIELD = viewListField('healthNodes', [], 'csv');

const SEVERITY_RANK: Record<FleetHealthSeverity, number> = {
  healthy: 0,
  warning: 1,
  degraded: 2,
  offline: 3,
};

export const FLEET_HEALTH_SEVERITY_LABELS: Record<FleetHealthSeverity, string> = {
  healthy: 'Healthy',
  warning: 'Warning',
  degraded: 'Degraded',
  offline: 'Offline',
};

export function worstFleetHealthSeverity(
  severities: readonly FleetHealthSeverity[],
): FleetHealthSeverity {
  return severities.reduce<FleetHealthSeverity>(
    (worst, next) => (SEVERITY_RANK[next] > SEVERITY_RANK[worst] ? next : worst),
    'healthy',
  );
}

function loadReasons(load: FleetNodeLoad): FleetHealthReason[] {
  const reasons: FleetHealthReason[] = [];
  if (load.headroom !== 'green')
    reasons.push({
      severity: load.headroom === 'red' ? 'degraded' : 'warning',
      text: `Headroom ${load.headroom}: CPU ${Math.round(load.cpuPercent)}%, memory ${Math.round(load.memoryPercent)}%, disk ${Math.round(load.diskPercent)}%`,
    });
  if (load.diskLevel !== 'ok')
    reasons.push({
      severity: load.diskLevel === 'critical' ? 'degraded' : 'warning',
      text: `Disk ${load.diskLevel}${load.diskFreeBytes === undefined ? '' : `: ${formatDiskBytes(load.diskFreeBytes)} free`}`,
    });
  if (load.tcpSeverity === 'critical' || load.tcpSeverity === 'warning')
    reasons.push({
      severity: load.tcpSeverity === 'critical' ? 'degraded' : 'warning',
      text: `TCP pressure ${load.tcpSeverity}`,
    });
  return reasons;
}

/**
 * Why a node needs attention, worst first. A node that cannot do its work (no headroom, a failing
 * CLI, no capture-helper, unreadable, below the supported minimum) is degraded; one that works but
 * differs from the gateway or the other nodes is a warning.
 */
export function nodeHealthReasons(node: FleetNodeFacts): FleetHealthReason[] {
  // Everything else about an offline node is its last known state, not a current problem.
  if (!node.online && !node.connected) return [{ severity: 'offline', text: 'Node is offline' }];
  const reasons: FleetHealthReason[] = [];
  if (!node.connected)
    reasons.push({ severity: 'warning', text: 'Node service is not connected to the gateway' });
  if (node.draining) reasons.push({ severity: 'warning', text: 'Draining: no new work starts' });
  if (node.build.behind)
    reasons.push({
      severity: node.build.freshness === 'incompatible' ? 'degraded' : 'warning',
      text: node.build.freshnessReason ?? 'Build is behind the gateway',
    });
  if (node.load) reasons.push(...loadReasons(node.load));
  for (const check of node.cli)
    if (check.status !== 'ok')
      reasons.push({
        severity: check.status === 'fail' ? 'degraded' : 'warning',
        text: `${check.label}: ${check.detail}`,
      });
  const { status, detail } = node.captureHelper;
  if (status === 'fail' || status === 'warn')
    reasons.push({
      severity: status === 'fail' ? 'degraded' : 'warning',
      text: `capture-helper: ${detail ?? (status === 'fail' ? 'not found' : 'version differs')}`,
    });
  if (node.parityError !== undefined)
    reasons.push({ severity: 'degraded', text: `Parity probe failed: ${node.parityError}` });
  if (node.parity.length > 0)
    reasons.push({
      severity: 'warning',
      text: `Differs from the other nodes: ${node.parity.map(({ label }) => label).join(', ')}`,
    });
  return reasons.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);
}

export function nodeHealthSeverity(node: FleetNodeFacts): FleetHealthSeverity {
  return worstFleetHealthSeverity(nodeHealthReasons(node).map(({ severity }) => severity));
}

export interface FleetHealthSummary {
  /** The worst of the gateway and its nodes; an offline node leaves the fleet degraded. */
  severity: Exclude<FleetHealthSeverity, 'offline'>;
  connectedNodes: number;
  totalNodes: number;
  nodes: Record<FleetHealthSeverity, number>;
  /** False until the first fast check: the severities are not a verdict yet. */
  checked: boolean;
}

export function summarizeFleetHealth(
  snapshot: Pick<FleetHealthSnapshot, 'gateway' | 'nodes' | 'checkedAt'>,
): FleetHealthSummary {
  const nodes: FleetHealthSummary['nodes'] = { healthy: 0, warning: 0, degraded: 0, offline: 0 };
  for (const { severity } of snapshot.nodes) nodes[severity] += 1;
  const worst = worstFleetHealthSeverity([
    snapshot.gateway.severity,
    ...snapshot.nodes.map(({ severity }) => severity),
  ]);
  return {
    severity: worst === 'offline' ? 'degraded' : worst,
    connectedNodes: snapshot.gateway.connectedNodes,
    totalNodes: snapshot.gateway.totalNodes,
    nodes,
    checked: snapshot.checkedAt.fast !== null,
  };
}

export function fleetHealthPillLabel(
  summary: Pick<FleetHealthSummary, 'connectedNodes' | 'totalNodes'>,
): string {
  return `Gateway + ${summary.connectedNodes}/${summary.totalNodes} Nodes`;
}

function matchesFilter(severity: FleetHealthSeverity, filter: FleetHealthFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'degraded':
      return severity === 'degraded' || severity === 'offline';
    case 'warnings':
      return severity === 'warning';
    case 'healthy':
      return severity === 'healthy';
  }
}

/** The nodes a filter keeps, worst first, then by name. */
export function filterFleetHealthNodes<T extends Pick<FleetNodeHealth, 'machine' | 'severity'>>(
  nodes: readonly T[],
  filter: FleetHealthFilter,
): T[] {
  return nodes
    .filter(({ severity }) => matchesFilter(severity, filter))
    .sort(
      (a, b) =>
        SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.machine.localeCompare(b.machine),
    );
}

/** `3d 4h`, `2h 5m`, `12m` or `<1m`. */
export function formatFleetUptime(seconds: number): string {
  const minutes = Math.floor(Math.max(0, seconds) / 60);
  if (minutes < 1) return '<1m';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** `CPU 12% · RAM 40% · Disk 61% (412 GB free)`. */
export function fleetNodeLoadLabel(load: FleetNodeLoad): string {
  const free =
    load.diskFreeBytes === undefined || load.diskFreeBytes < DISK_GB / 10
      ? ''
      : ` (${formatDiskBytes(load.diskFreeBytes)} free)`;
  return `CPU ${Math.round(load.cpuPercent)}% · RAM ${Math.round(load.memoryPercent)}% · Disk ${Math.round(load.diskPercent)}%${free}`;
}

/** One line of a health card. `unknown`: nothing was read yet, which is not a verdict. */
export type FleetHealthFact = Omit<FleetHealthCheck, 'status'> & {
  status: FleetHealthCheckStatus | 'unknown';
};

function buildFact(node: FleetNodeFacts): FleetHealthFact {
  const { buildSha, protocolVersion, freshness, freshnessReason, behind } = node.build;
  const known = [
    shortBuildSha(buildSha),
    protocolVersion && `protocol ${protocolVersion}`,
    freshnessReason,
  ].filter(Boolean);
  return {
    id: 'build',
    label: 'Build',
    status:
      freshness === undefined || freshness === 'unknown'
        ? 'unknown'
        : freshness === 'incompatible'
          ? 'fail'
          : behind
            ? 'warn'
            : 'ok',
    detail: known.join(' · ') || 'No build reported',
  };
}

function loadFact({ load }: FleetNodeFacts): FleetHealthFact {
  if (!load) return { id: 'load', label: 'Load', status: 'unknown', detail: 'No current sample' };
  const worst = worstFleetHealthSeverity(loadReasons(load).map(({ severity }) => severity));
  return {
    id: 'load',
    label: 'Load',
    status: worst === 'healthy' ? 'ok' : worst === 'warning' ? 'warn' : 'fail',
    detail: `${fleetNodeLoadLabel(load)} · headroom ${load.headroom}`,
  };
}

function parityFacts(node: FleetNodeFacts): FleetHealthFact[] {
  const base = { id: 'parity', label: 'Parity' };
  if (node.parityError !== undefined)
    return [{ ...base, status: 'fail', detail: `Probe failed: ${node.parityError}` }];
  if (node.parityCheckedAt === undefined)
    return [{ ...base, status: 'unknown', detail: 'Not checked yet' }];
  if (node.parity.length === 0)
    return [{ ...base, status: 'ok', detail: 'No difference from the other nodes' }];
  // A difference between nodes is a warning for this one, whichever node is the odd one out.
  return node.parity.map((check) => ({ ...check, status: 'warn' }));
}

/** The lines of an expanded node card. */
export function fleetNodeFacts(node: FleetNodeFacts): FleetHealthFact[] {
  const { status, version, detail } = node.captureHelper;
  return [
    buildFact(node),
    loadFact(node),
    {
      id: 'capture-helper',
      label: 'capture-helper',
      status,
      detail:
        [version, detail].filter(Boolean).join(' · ') ||
        (status === 'unknown' ? 'Not checked yet' : 'Installed'),
    },
    ...node.cli,
    ...parityFacts(node),
  ];
}

/** `v1.2.3 · abc1234 · protocol 0.9 · up 3h 2m`, with the drain state when it applies. */
export function fleetGatewayLabel(gateway: FleetHealthGateway): string {
  return [
    `v${gateway.version}`,
    shortBuildSha(gateway.buildSha),
    `protocol ${gateway.protocolVersion}`,
    `up ${formatFleetUptime(gateway.uptimeSec)}`,
    gateway.drain.draining && 'draining',
  ]
    .filter(Boolean)
    .join(' · ');
}

/** `Connected · up 2h 5m`, `Draining · …`, `Offline`. */
export function fleetNodeStateLabel(node: FleetNodeFacts): string {
  if (!node.connected) return node.online ? 'Not connected to the gateway' : 'Offline';
  return [
    node.draining ? 'Draining' : 'Connected',
    node.uptimeSec !== undefined && `up ${formatFleetUptime(node.uptimeSec)}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** The gateway checks that need attention; the Doctor lists all of them. */
export function fleetGatewayIssues(gateway: FleetHealthGateway): FleetHealthCheck[] {
  return gateway.checks.filter(({ status }) => status !== 'ok');
}
