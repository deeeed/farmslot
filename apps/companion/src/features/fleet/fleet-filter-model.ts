import {
  isColdReadySlot,
  type MachineHealth,
  type Run,
  type RunListRow,
  slotHealthHasFailure,
  type SlotStatus,
} from '@farmslot/protocol';

import { isCompanionMachineUnhealthy } from '../../lib/copilot-handoff';
import { runDisplayTitle } from '../../lib/run-display';

export type FleetStatusFilter = 'all' | 'busy' | 'ready' | 'issues';

export interface FleetCountsSummary {
  total: number;
  busy: number;
  ready: number;
  issues: number;
  disabled: number;
}

export interface FilterFleetSlotsOptions {
  query: string;
  statusFilter: FleetStatusFilter;
  latestRunBySlot?: ReadonlyMap<string, Run | RunListRow>;
  runById?: ReadonlyMap<string, Run | RunListRow>;
  machines?: readonly MachineHealth[];
  showDisabled?: boolean;
}

export interface FilteredFleetSlotsResult {
  activeSlots: SlotStatus[];
  visibleSlots: SlotStatus[];
  disabledSlots: SlotStatus[];
  hiddenDisabledCount: number;
}

export function isFleetSlotDisabled(slot: SlotStatus): boolean {
  return slot.lifecycle === 'disabled' || !slot.enabled;
}

/**
 * Whether a slot needs attention. A cold ready slot (device or dev server not booted yet) is
 * idle and healthy: dispatch still takes it and prepare boots what it needs.
 */
export function fleetSlotHasIssue(
  slot: SlotStatus,
  machineById?: ReadonlyMap<string, MachineHealth>,
): boolean {
  if (
    Boolean(slot.workspaceError?.trim()) ||
    Boolean(slot.configError?.trim()) ||
    Boolean(slot.repoBlocker?.trim()) ||
    Boolean(slot.missingFromPool)
  ) {
    return true;
  }
  if (slotHealthHasFailure(slot.health)) {
    return true;
  }
  const machine = machineById?.get(slot.machine);
  if (machine && isCompanionMachineUnhealthy(machine)) {
    return true;
  }
  if (
    !isFleetSlotDisabled(slot) &&
    !slot.dispatchable &&
    slot.lifecycle !== 'busy' &&
    slot.lifecycle !== 'held' &&
    slot.lifecycle !== 'manual' &&
    !isColdReadySlot(slot)
  ) {
    return true;
  }
  return false;
}

function machineMap(
  machines?: readonly MachineHealth[],
): ReadonlyMap<string, MachineHealth> | undefined {
  if (!machines || machines.length === 0) return undefined;
  return new Map(machines.map((machine) => [machine.machine, machine] as const));
}

export function summarizeFleetCounts(
  slots: readonly SlotStatus[],
  machines?: readonly MachineHealth[],
): FleetCountsSummary {
  const byMachine = machineMap(machines);
  let busy = 0;
  let ready = 0;
  let issues = 0;
  let disabled = 0;

  for (const slot of slots) {
    const slotDisabled = isFleetSlotDisabled(slot);
    if (slotDisabled) {
      disabled += 1;
      continue;
    }
    if (slot.lifecycle === 'busy') busy += 1;
    else if (slot.lifecycle === 'ready') ready += 1;
    if (fleetSlotHasIssue(slot, byMachine)) issues += 1;
  }

  return {
    total: slots.length - disabled,
    busy,
    ready,
    issues,
    disabled,
  };
}

function resolveContextRunForSlot(
  slot: SlotStatus,
  latestRunBySlot?: ReadonlyMap<string, Run | RunListRow>,
  runById?: ReadonlyMap<string, Run | RunListRow>,
): Run | RunListRow | null {
  if (slot.currentRunId) {
    return runById?.get(slot.currentRunId) ?? latestRunBySlot?.get(slot.slot) ?? null;
  }
  return latestRunBySlot?.get(slot.slot) ?? null;
}

function matchesQuery(
  slot: SlotStatus,
  needle: string,
  contextRun: Run | RunListRow | null,
): boolean {
  if (!needle) return true;
  const runTitle = contextRun ? runDisplayTitle(contextRun, Infinity) : null;
  const fields: Array<string | null | undefined> = [
    slot.slot,
    slot.machine,
    slot.project,
    slot.branch,
    slot.currentTicketOrPr,
    slot.currentRunId,
    contextRun?.id,
    contextRun?.ticketOrPr,
    contextRun?.summary,
    contextRun?.branch,
    runTitle?.title,
    runTitle?.subtitle,
  ];
  return fields.some((value) => Boolean(value && value.toLowerCase().includes(needle)));
}

function matchesStatusFilter(
  slot: SlotStatus,
  statusFilter: FleetStatusFilter,
  byMachine?: ReadonlyMap<string, MachineHealth>,
): boolean {
  switch (statusFilter) {
    case 'all':
      return true;
    case 'busy':
      return !isFleetSlotDisabled(slot) && slot.lifecycle === 'busy';
    case 'ready':
      return !isFleetSlotDisabled(slot) && slot.lifecycle === 'ready';
    case 'issues':
      return fleetSlotHasIssue(slot, byMachine);
  }
}

/**
 * Filters fleet slots by search query and quick status filter, and partitions disabled
 * slots so they stay collapsed by default unless `showDisabled` is toggled on or a
 * non-empty search query is active.
 */
export function filterFleetSlots(
  slots: readonly SlotStatus[],
  options: FilterFleetSlotsOptions,
): FilteredFleetSlotsResult {
  const needle = options.query.trim().toLowerCase();
  const hasQuery = needle.length > 0;
  const showDisabled = Boolean(options.showDisabled);
  const byMachine = machineMap(options.machines);

  const activeMatches: SlotStatus[] = [];
  const disabledMatches: SlotStatus[] = [];

  for (const slot of slots) {
    const contextRun = resolveContextRunForSlot(slot, options.latestRunBySlot, options.runById);
    if (!matchesQuery(slot, needle, contextRun)) continue;

    if (isFleetSlotDisabled(slot)) {
      if (
        options.statusFilter === 'all' ||
        matchesStatusFilter(slot, options.statusFilter, byMachine)
      ) {
        disabledMatches.push(slot);
      }
      continue;
    }

    if (matchesStatusFilter(slot, options.statusFilter, byMachine)) {
      activeMatches.push(slot);
    }
  }

  const includeDisabled = hasQuery || showDisabled;
  const visibleSlots = includeDisabled ? [...activeMatches, ...disabledMatches] : activeMatches;
  const hiddenDisabledCount = includeDisabled ? 0 : disabledMatches.length;

  return {
    activeSlots: activeMatches,
    visibleSlots,
    disabledSlots: disabledMatches,
    hiddenDisabledCount,
  };
}
