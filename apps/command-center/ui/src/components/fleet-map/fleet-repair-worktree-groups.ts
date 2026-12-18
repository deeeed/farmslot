import {
  type FleetPRRepairWorktreeHost,
  repairWorktreeOnlyMachines,
  type SlotStatus,
} from '@farmslot/protocol';

export interface FleetGroup {
  key: string;
  slots: SlotStatus[];
}

/** Adds a slot-less group for each host that retains repair worktrees (shared rule). */
export function withRepairWorktreeHosts(
  groups: FleetGroup[],
  hosts: ReadonlyMap<string, FleetPRRepairWorktreeHost>,
  filters: { slotFiltered: boolean; machines: readonly string[] },
): FleetGroup[] {
  const extra = repairWorktreeOnlyMachines(
    hosts,
    groups.map((group) => group.key),
    filters,
  ).map((key) => ({ key, slots: [] }));
  return extra.length ? [...groups, ...extra].sort((a, b) => a.key.localeCompare(b.key)) : groups;
}
