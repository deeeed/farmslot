import type { FleetPRRepairWorktreeHost, SlotStatus } from '@farmslot/protocol';

export interface FleetGroup {
  key: string;
  slots: SlotStatus[];
}

/**
 * Appends hosts that retain repair worktrees but have no slot group, so a
 * checkout on a slot-less host stays visible. Slot filters hide them, since a
 * filtered view only lists matching slots; a machine filter keeps listed hosts.
 */
export function withRepairWorktreeHosts(
  groups: FleetGroup[],
  hosts: ReadonlyMap<string, FleetPRRepairWorktreeHost>,
  filters: { slotFiltered: boolean; machines: readonly string[] },
): FleetGroup[] {
  if (!hosts.size || filters.slotFiltered) return groups;
  const shown = new Set(groups.map((group) => group.key));
  const extra = [...hosts.keys()]
    .filter(
      (machine) =>
        !shown.has(machine) &&
        (filters.machines.length === 0 || filters.machines.includes(machine)),
    )
    .map((key) => ({ key, slots: [] }));
  return extra.length ? [...groups, ...extra].sort((a, b) => a.key.localeCompare(b.key)) : groups;
}
