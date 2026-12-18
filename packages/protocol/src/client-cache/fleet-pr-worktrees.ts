import type { PRMonitor, PRRepairWorkspaceSnapshot } from '../contracts/pr-monitoring.js';

import { buildMonitoredPRRouteHash, prMonitorZeroSlotSummary } from './execution-plan-view.js';

/** Lifecycle of one materialized `.pr-repair-workspaces` checkout. */
export type FleetPRRepairWorktreeTtlState = 'active' | 'idle' | 'pruning';

export interface FleetPRRepairWorktreeEntry {
  monitorId: string;
  monitorRevision: number;
  workspaceId: string;
  machine: string;
  tier: PRRepairWorkspaceSnapshot['tier'];
  tierShortLabel: 'A' | 'B';
  ttlState: FleetPRRepairWorktreeTtlState;
  /** Idle TTL deadline; clients render the countdown against their own clock. */
  idleExpiresAt?: string;
  diskBytes: number;
  host: string;
  repo: string;
  prNumber: number;
  prRef: string;
  prUrl: string;
  prsRouteHash: string;
  activeRepairRunId?: string;
  canPrune: boolean;
  /** Why Prune is unavailable, matching the gateway's ownership guard. */
  pruneBlockedReason?: string;
}

export interface FleetPRRepairWorktreeHost {
  machine: string;
  count: number;
  activeCount: number;
  idleCount: number;
  diskBytes: number;
  entries: FleetPRRepairWorktreeEntry[];
}

/**
 * Mirrors the gateway prune guard (`findActiveRepairOwnership`): a running or
 * queued repair bound to this workspace, or not yet bound to any, owns it even
 * before a run id exists.
 */
function owningRepair(monitor: PRMonitor, workspaceId: string) {
  return (monitor.repairs ?? []).find(
    (repair) =>
      (repair.state === 'running' || repair.state === 'queued') &&
      (!repair.workspaceId || repair.workspaceId === workspaceId),
  );
}

function pruneBlockedReason(
  monitor: PRMonitor,
  ws: PRRepairWorkspaceSnapshot,
  summaryCanPrune: boolean,
): string | undefined {
  if (ws.state === 'pruning') return 'Prune already in progress';
  const repair = owningRepair(monitor, ws.workspaceId);
  if (repair)
    return repair.runId
      ? `Repair run ${repair.runId} (${repair.state}) owns this worktree`
      : `Repair ${repair.id} (${repair.state}) owns this worktree`;
  if (ws.state === 'active' || !summaryCanPrune) return 'An active repair owns this worktree';
  return undefined;
}

/**
 * Groups materialized zero-slot repair worktrees by host machine from the
 * `prWatch.list` monitors already held by the client. Pruned and absent
 * workspaces are skipped, so hosts without checkouts never appear.
 */
export function projectFleetPRRepairWorktrees(
  monitors: readonly PRMonitor[],
): Map<string, FleetPRRepairWorktreeHost> {
  const hosts = new Map<string, FleetPRRepairWorktreeHost>();
  for (const monitor of monitors) {
    const ws = monitor.repairWorkspace;
    if (!ws) continue;
    const summary = prMonitorZeroSlotSummary(monitor);
    if (!summary.hasMaterializedWorkspace) continue;
    const { host, repo, number: prNumber } = monitor.config.pr;
    const blocked = pruneBlockedReason(monitor, ws, summary.canPrune);
    const ttlState: FleetPRRepairWorktreeTtlState =
      ws.state === 'pruning'
        ? 'pruning'
        : summary.hasActiveRepair || ws.state === 'active'
          ? 'active'
          : 'idle';
    const entry: FleetPRRepairWorktreeEntry = {
      monitorId: monitor.id,
      monitorRevision: monitor.revision,
      workspaceId: ws.workspaceId,
      machine: ws.machine,
      tier: ws.tier,
      tierShortLabel: ws.tier === 'tier-b' ? 'B' : 'A',
      ttlState,
      ...(ws.idleExpiresAt ? { idleExpiresAt: ws.idleExpiresAt } : {}),
      diskBytes: summary.workspaceBytes,
      host,
      repo,
      prNumber,
      prRef: `${repo}#${prNumber}`,
      prUrl: `https://${host}/${repo}/pull/${prNumber}`,
      prsRouteHash: buildMonitoredPRRouteHash(monitor),
      ...(summary.activeRepairRunId ? { activeRepairRunId: summary.activeRepairRunId } : {}),
      canPrune: !blocked,
      ...(blocked ? { pruneBlockedReason: blocked } : {}),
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
    else if (entry.ttlState === 'idle') group.idleCount += 1;
  }
  for (const group of hosts.values())
    group.entries.sort(
      (a, b) => a.prRef.localeCompare(b.prRef) || a.workspaceId.localeCompare(b.workspaceId),
    );
  return hosts;
}

/** True while an idle deadline is still ahead of `now`, so a client clock tick changes a label. */
export function hasRepairWorktreeCountdown(
  entries: readonly Pick<FleetPRRepairWorktreeEntry, 'ttlState' | 'idleExpiresAt'>[],
  now: number,
): boolean {
  return entries.some(
    (entry) =>
      entry.ttlState === 'idle' &&
      entry.idleExpiresAt !== undefined &&
      Date.parse(entry.idleExpiresAt) > now,
  );
}

/**
 * Machines that retain repair worktrees but have no slot group on screen, so
 * Fleet still lists them. Slot filters (status, search, project) hide them, as
 * a filtered view lists matching slots only; a machine filter keeps the
 * machines it selects.
 */
export function repairWorktreeOnlyMachines(
  hosts: ReadonlyMap<string, FleetPRRepairWorktreeHost>,
  shownMachines: Iterable<string>,
  filters: { slotFiltered: boolean; machines: readonly string[] },
): string[] {
  if (!hosts.size || filters.slotFiltered) return [];
  const shown = new Set(shownMachines);
  return [...hosts.keys()]
    .filter(
      (machine) =>
        !shown.has(machine) &&
        (filters.machines.length === 0 || filters.machines.includes(machine)),
    )
    .sort();
}

/** TTL label at `now`: `active repair`, `pruning`, `idle 12m left`, `idle TTL expired`. */
export function formatRepairWorktreeTtl(
  entry: Pick<FleetPRRepairWorktreeEntry, 'ttlState' | 'idleExpiresAt'>,
  now: number,
): string {
  if (entry.ttlState === 'active') return 'active repair';
  if (entry.ttlState === 'pruning') return 'pruning';
  const expiresAt = entry.idleExpiresAt ? Date.parse(entry.idleExpiresAt) : Number.NaN;
  if (!Number.isFinite(expiresAt)) return 'idle';
  const remaining = expiresAt - now;
  if (remaining <= 0) return 'idle TTL expired';
  const minutes = Math.ceil(remaining / 60_000);
  return minutes >= 60
    ? `idle ${Math.floor(minutes / 60)}h ${minutes % 60}m left`
    : `idle ${minutes}m left`;
}
