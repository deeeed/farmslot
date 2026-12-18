import {
  type FleetPRRepairWorktreeEntry,
  type FleetPRRepairWorktreeHost,
  formatRepairWorktreeTtl,
  type PRWatchPruneWorkspaceParams,
} from '@farmslot/protocol';
import { formatBytes } from '@farmslot/protocol/format';

/** `2 worktrees, 8.0 MB, 1 active` for the collapsed host row. */
export function repairWorktreeHostSummary(host: FleetPRRepairWorktreeHost): string {
  const noun = host.count === 1 ? 'worktree' : 'worktrees';
  const active = host.activeCount ? `, ${host.activeCount} active` : '';
  return `${host.count} ${noun}, ${formatBytes(host.diskBytes)}${active}`;
}

/** `Tier A, idle 10m left, 4.0 MB` for one entry at `now`. */
export function repairWorktreeEntryDetail(entry: FleetPRRepairWorktreeEntry, now: number): string {
  return `Tier ${entry.tierShortLabel}, ${formatRepairWorktreeTtl(entry, now)}, ${formatBytes(entry.diskBytes)}`;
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

/** A prune rejection shows only while the workspace it targeted is still on this host. */
export function repairWorktreeFailureForHost<T extends { workspaceId: string }>(
  host: FleetPRRepairWorktreeHost,
  failure: T | undefined,
): T | undefined {
  return failure && host.entries.some((entry) => entry.workspaceId === failure.workspaceId)
    ? failure
    : undefined;
}
