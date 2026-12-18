import { useMemo, useRef } from 'react';

import {
  type FleetPRRepairWorktreeHost,
  type FleetStatus,
  type MachineHealth,
  repairWorktreeOnlyMachines,
  type Run,
  type RunListRow,
  type SlotStatus,
} from '@farmslot/protocol';

import { buildFleetMachineSections } from '../../lib/copilot-handoff';
import { filterSlots, type GlobalFilters } from '../../store/filters';

import {
  filterFleetSlots,
  type FleetStatusFilter,
  summarizeFleetCounts,
} from './fleet-filter-model';

export type FleetListItem =
  | { type: 'header'; title: string; count: number; machineHealth?: MachineHealth }
  | { type: 'sources'; nodeId: string }
  | { type: 'repair-worktrees'; host: FleetPRRepairWorktreeHost }
  | {
      type: 'slot';
      slot: SlotStatus;
      contextRun: Run | RunListRow | null;
      contextRunId: string | null;
    }
  | { type: 'disabled-toggle'; count: number; expanded: boolean };

export interface UseFleetListDataInput {
  focused: boolean;
  authorityEpoch: number;
  fleet: FleetStatus | null;
  runs: readonly RunListRow[];
  filters: GlobalFilters;
  hasGlobalFilters: boolean;
  deferredQuery: string;
  statusFilter: FleetStatusFilter;
  showDisabled: boolean;
  /** Retained zero-slot repair worktrees per machine (prWatch.list projection). */
  repairWorktreeHosts: ReadonlyMap<string, FleetPRRepairWorktreeHost>;
}

function runTimestamp(run: Run | RunListRow): number {
  return Date.parse(run.updatedAt || run.completedAt || run.createdAt || '') || 0;
}

function latestRunBySlot(runs: readonly RunListRow[]): Map<string, RunListRow> {
  const bySlot = new Map<string, RunListRow>();
  for (const run of runs) {
    if (!run.slotId) continue;
    const existing = bySlot.get(run.slotId);
    if (!existing || runTimestamp(run) > runTimestamp(existing)) bySlot.set(run.slotId, run);
  }
  return bySlot;
}

function buildSlotRow(
  slot: SlotStatus,
  runById: ReadonlyMap<string, RunListRow>,
  runBySlot: ReadonlyMap<string, RunListRow>,
): FleetListItem {
  return {
    type: 'slot' as const,
    slot,
    contextRun: slot.currentRunId
      ? (runById.get(slot.currentRunId) ?? runBySlot.get(slot.slot) ?? null)
      : (runBySlot.get(slot.slot) ?? null),
    contextRunId: slot.currentRunId ?? runBySlot.get(slot.slot)?.id ?? null,
  };
}

function buildFleetListItems(params: {
  sections: ReturnType<typeof buildFleetMachineSections>;
  disabledSlots: readonly SlotStatus[];
  hasSearchQuery: boolean;
  showDisabled: boolean;
  runById: ReadonlyMap<string, RunListRow>;
  runBySlot: ReadonlyMap<string, RunListRow>;
  repairWorktreeHosts: ReadonlyMap<string, FleetPRRepairWorktreeHost>;
  worktreeFilters: { slotFiltered: boolean; machines: readonly string[] };
}): FleetListItem[] {
  const { sections, disabledSlots, hasSearchQuery, showDisabled, runById, runBySlot } = params;
  const toRow = (slot: SlotStatus) => buildSlotRow(slot, runById, runBySlot);
  const repairRow = (machine: string): FleetListItem[] => {
    const host = params.repairWorktreeHosts.get(machine);
    return host ? [{ type: 'repair-worktrees', host }] : [];
  };
  const rows: FleetListItem[] = sections.flatMap((section) => [
    {
      type: 'header' as const,
      title: section.title,
      count: section.data.length,
      machineHealth: section.machineHealth,
    },
    ...repairRow(section.title),
    { type: 'sources' as const, nodeId: section.title },
    ...section.data.map(toRow),
  ]);
  // A host can retain repair worktrees with no slots; Fleet still lists it (shared rule).
  for (const machine of repairWorktreeOnlyMachines(
    params.repairWorktreeHosts,
    sections.map((section) => section.title),
    params.worktreeFilters,
  ))
    rows.push({ type: 'header', title: machine, count: 0 }, ...repairRow(machine));
  if (!hasSearchQuery && disabledSlots.length > 0) {
    rows.push({
      type: 'disabled-toggle',
      count: disabledSlots.length,
      expanded: showDisabled,
    });
    if (showDisabled) {
      rows.push(...disabledSlots.map(toRow));
    }
  }
  return rows;
}

/**
 * Derives Fleet screen sections, counts, and list items while latching store inputs when blurred
 * so background heartbeats do not rebuild Fleet lists on another tab. Resets on `authorityEpoch`
 * so switching accounts while blurred never retains stale slots or runs.
 */
export function useFleetListData(input: UseFleetListDataInput) {
  const focusedInputsRef = useRef(input);
  if (input.focused || focusedInputsRef.current.authorityEpoch !== input.authorityEpoch) {
    focusedInputsRef.current = input;
  }
  const {
    fleet: listFleet,
    runs: listRuns,
    filters: listFilters,
    hasGlobalFilters: listHasGlobalFilters,
    deferredQuery: listQuery,
    statusFilter: listStatusFilter,
    showDisabled: listShowDisabled,
    repairWorktreeHosts: listRepairWorktreeHosts,
  } = focusedInputsRef.current;

  const scopedSlots = useMemo(
    () => (listFleet ? filterSlots(listFleet.slots, listFilters) : []),
    [listFleet, listFilters],
  );
  const fleetCounts = useMemo(
    () => summarizeFleetCounts(scopedSlots, listFleet?.machines),
    [listFleet?.machines, scopedSlots],
  );
  const runBySlot = useMemo(() => latestRunBySlot(listRuns), [listRuns]);
  const runById = useMemo(() => new Map(listRuns.map((run) => [run.id, run] as const)), [listRuns]);
  const fleetFilterResult = useMemo(
    () =>
      filterFleetSlots(scopedSlots, {
        query: listQuery,
        statusFilter: listStatusFilter,
        latestRunBySlot: runBySlot,
        runById,
        machines: listFleet?.machines,
        showDisabled: listShowDisabled,
      }),
    [
      listFleet?.machines,
      listQuery,
      listShowDisabled,
      listStatusFilter,
      runById,
      runBySlot,
      scopedSlots,
    ],
  );

  const hasSearchQuery = listQuery.trim().length > 0;
  const hasAnyFilter = listHasGlobalFilters || hasSearchQuery || listStatusFilter !== 'all';
  const sectionSlots = hasSearchQuery
    ? fleetFilterResult.visibleSlots
    : fleetFilterResult.activeSlots;
  const sections = useMemo(
    () => buildFleetMachineSections(sectionSlots, listFleet?.machines, hasAnyFilter),
    [hasAnyFilter, listFleet?.machines, sectionSlots],
  );
  const listItems = useMemo(
    () =>
      buildFleetListItems({
        sections,
        disabledSlots: fleetFilterResult.disabledSlots,
        hasSearchQuery,
        showDisabled: listShowDisabled,
        runById,
        runBySlot,
        repairWorktreeHosts: listRepairWorktreeHosts,
        worktreeFilters: {
          slotFiltered:
            hasSearchQuery || listStatusFilter !== 'all' || listFilters.projects.length > 0,
          machines: listFilters.machines,
        },
      }),
    [
      fleetFilterResult.disabledSlots,
      hasSearchQuery,
      listFilters,
      listStatusFilter,
      listRepairWorktreeHosts,
      listShowDisabled,
      runById,
      runBySlot,
      sections,
    ],
  );
  const stickyHeaderIndices = useMemo(
    () =>
      listItems
        .map((item, index) => (item.type === 'header' ? index : -1))
        .filter((index) => index >= 0),
    [listItems],
  );

  return {
    fleet: listFleet,
    scopedSlots,
    fleetCounts,
    sections,
    listItems,
    stickyHeaderIndices,
    hasAnyFilter,
    hasGlobalFilters: listHasGlobalFilters,
  };
}
