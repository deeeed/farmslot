import {
  type FleetPRRepairWorktreeEntry,
  type FleetPRRepairWorktreeHost,
  formatRepairWorktreeBytes,
  formatRepairWorktreeTtl,
  type PRWatchPruneWorkspaceParams,
} from '@farmslot/protocol';

/** `2 worktrees, 8.0 MB, 1 active` for the collapsed host row. */
export function repairWorktreeHostSummary(host: FleetPRRepairWorktreeHost): string {
  const noun = host.count === 1 ? 'worktree' : 'worktrees';
  const active = host.activeCount ? `, ${host.activeCount} active` : '';
  return `${host.count} ${noun}, ${formatRepairWorktreeBytes(host.diskBytes)}${active}`;
}

/** `Tier A, idle 10m left, 4.0 MB` for one entry. */
export function repairWorktreeEntryDetail(entry: FleetPRRepairWorktreeEntry): string {
  return `Tier ${entry.tierShortLabel}, ${formatRepairWorktreeTtl(entry)}, ${formatRepairWorktreeBytes(entry.diskBytes)}`;
}

/** Targets the exact host workspace so a re-materialized checkout is never pruned by accident. */
export function repairWorktreePruneParams(
  entry: FleetPRRepairWorktreeEntry,
): PRWatchPruneWorkspaceParams {
  return {
    id: entry.monitorId,
    revision: entry.monitorRevision,
    machine: entry.machine,
    workspaceId: entry.workspaceId,
  };
}
