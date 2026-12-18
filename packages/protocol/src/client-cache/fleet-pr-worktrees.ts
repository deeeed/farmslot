import type { PRMonitor, PRRepairWorkspaceSnapshot } from '../contracts/pr-monitoring.js';

import { buildMonitoredPRRouteHash, prMonitorZeroSlotSummary } from './execution-plan-view.js';

/** Idle countdown state of one materialized `.pr-repair-workspaces` checkout. */
export type FleetPRRepairWorktreeTtlState = 'active' | 'idle' | 'expired' | 'pruning';

export interface FleetPRRepairWorktreeEntry {
  monitorId: string;
  monitorRevision: number;
  workspaceId: string;
  machine: string;
  tier: PRRepairWorkspaceSnapshot['tier'];
  tierShortLabel: 'A' | 'B';
  ttlState: FleetPRRepairWorktreeTtlState;
  /** Milliseconds until the idle TTL prunes the checkout; only set while idle. */
  idleRemainingMs?: number;
  idleExpiresAt?: string;
  diskBytes: number;
  footprintLabel: string;
  host: string;
  repo: string;
  prNumber: number;
  prRef: string;
  prUrl: string;
  prsRouteHash: string;
  activeRepairRunId?: string;
  canPrune: boolean;
}

export interface FleetPRRepairWorktreeHost {
  machine: string;
  count: number;
  activeCount: number;
  idleCount: number;
  diskBytes: number;
  entries: FleetPRRepairWorktreeEntry[];
}

function ttlState(
  ws: PRRepairWorkspaceSnapshot,
  hasActiveRepair: boolean,
  now: number,
): Pick<FleetPRRepairWorktreeEntry, 'ttlState' | 'idleRemainingMs'> {
  if (ws.state === 'pruning') return { ttlState: 'pruning' };
  if (hasActiveRepair || ws.state === 'active') return { ttlState: 'active' };
  const expiresAt = ws.idleExpiresAt ? Date.parse(ws.idleExpiresAt) : Number.NaN;
  if (!Number.isFinite(expiresAt)) return { ttlState: 'idle' };
  const remaining = expiresAt - now;
  return remaining > 0
    ? { ttlState: 'idle', idleRemainingMs: remaining }
    : { ttlState: 'expired', idleRemainingMs: 0 };
}

/**
 * Groups materialized zero-slot repair worktrees by host machine from the
 * `prWatch.list` monitors already held by the client. Pruned and absent
 * workspaces are skipped, so hosts without checkouts never appear.
 */
export function projectFleetPRRepairWorktrees(
  monitors: readonly PRMonitor[],
  now: number = Date.now(),
): Map<string, FleetPRRepairWorktreeHost> {
  const hosts = new Map<string, FleetPRRepairWorktreeHost>();
  for (const monitor of monitors) {
    const ws = monitor.repairWorkspace;
    if (!ws) continue;
    const summary = prMonitorZeroSlotSummary(monitor);
    if (!summary.hasMaterializedWorkspace) continue;
    const { host, repo, number: prNumber } = monitor.config.pr;
    const entry: FleetPRRepairWorktreeEntry = {
      monitorId: monitor.id,
      monitorRevision: monitor.revision,
      workspaceId: ws.workspaceId,
      machine: ws.machine,
      tier: ws.tier,
      tierShortLabel: ws.tier === 'tier-b' ? 'B' : 'A',
      ...ttlState(ws, summary.hasActiveRepair, now),
      ...(ws.idleExpiresAt ? { idleExpiresAt: ws.idleExpiresAt } : {}),
      diskBytes: summary.workspaceBytes,
      footprintLabel: summary.workspaceFootprintLabel,
      host,
      repo,
      prNumber,
      prRef: `${repo}#${prNumber}`,
      prUrl: `https://${host}/${repo}/pull/${prNumber}`,
      prsRouteHash: buildMonitoredPRRouteHash(monitor),
      ...(summary.activeRepairRunId ? { activeRepairRunId: summary.activeRepairRunId } : {}),
      canPrune: summary.canPrune,
    };
    let group = hosts.get(ws.machine);
    if (!group) {
      group = {
        machine: ws.machine,
        count: 0,
        activeCount: 0,
        idleCount: 0,
        diskBytes: 0,
        entries: [],
      };
      hosts.set(ws.machine, group);
    }
    group.entries.push(entry);
    group.count += 1;
    group.diskBytes += entry.diskBytes;
    if (entry.ttlState === 'active') group.activeCount += 1;
    else if (entry.ttlState !== 'pruning') group.idleCount += 1;
  }
  for (const group of hosts.values())
    group.entries.sort(
      (a, b) => a.prRef.localeCompare(b.prRef) || a.workspaceId.localeCompare(b.workspaceId),
    );
  return hosts;
}

/** Compact byte label shared by host strips (`0 B`, `512 KB`, `1.5 MB`, `2.0 GB`). */
export function formatRepairWorktreeBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  const kb = 1024;
  const mb = kb * 1024;
  const gb = mb * 1024;
  if (bytes >= gb) return `${(bytes / gb).toFixed(1)} GB`;
  if (bytes >= mb) return `${(bytes / mb).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / kb))} KB`;
}

/** Human TTL label: `active repair`, `pruning`, `idle 12m left`, `idle TTL expired`. */
export function formatRepairWorktreeTtl(
  entry: Pick<FleetPRRepairWorktreeEntry, 'ttlState' | 'idleRemainingMs'>,
): string {
  if (entry.ttlState === 'active') return 'active repair';
  if (entry.ttlState === 'pruning') return 'pruning';
  if (entry.ttlState === 'expired') return 'idle TTL expired';
  if (entry.idleRemainingMs === undefined) return 'idle';
  const minutes = Math.ceil(entry.idleRemainingMs / 60_000);
  return minutes >= 60
    ? `idle ${Math.floor(minutes / 60)}h ${minutes % 60}m left`
    : `idle ${minutes}m left`;
}
