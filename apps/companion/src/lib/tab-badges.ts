import {
  buildSlotMultiplexerSummary,
  type RunListRow,
  selectRunList,
  slotMachineMap,
  type SlotStatus,
} from '@farmslot/protocol';

import { filterCompanionPlanInputs } from '../features/planning/plan-model';

export interface TabBadgeInput {
  runs: readonly RunListRow[];
  slots: readonly SlotStatus[];
  selectedProjects: readonly string[];
  selectedMachines: readonly string[];
}

export interface TabBadgeCounts {
  reviewBadgeCount: number;
  planBadgeCount: number;
}

/**
 * Formats a tab badge count for React Navigation `tabBarBadge`, capping at `'99+'`
 * and hiding zero/negative/non-finite counts.
 */
export function formatTabBadge(count: number): number | string | undefined {
  if (!Number.isFinite(count) || count <= 0) return undefined;
  const normalized = Math.floor(count);
  if (normalized <= 0) return undefined;
  return normalized > 99 ? '99+' : normalized;
}

/**
 * Computes Review and Plan tab badge counts aligned with active global project/machine filters:
 * - `reviewBadgeCount`: active runs matching `selectRunList(..., { scope: 'running' })`.
 * - `planBadgeCount`: parked 0-slot runs from `buildSlotMultiplexerSummary` that await decision
 *   or are queued for restore.
 */
export function computeTabBadgeCounts({
  runs,
  slots,
  selectedProjects,
  selectedMachines,
}: TabBadgeInput): TabBadgeCounts {
  const reviewRuns = selectRunList(runs, {
    scope: 'running',
    projects: selectedProjects,
    machines: selectedMachines,
    slotMachines: slotMachineMap(slots),
  });

  const filteredPlan = filterCompanionPlanInputs({
    slots,
    runs,
    queueItems: [],
    selectedProjects,
    selectedMachines,
  });
  const planSummary = buildSlotMultiplexerSummary(filteredPlan);
  const planBadgeCount = planSummary.parkedRuns.all.filter(
    (parked) => parked.category === 'needsDecision' || parked.restorePending,
  ).length;

  return {
    reviewBadgeCount: reviewRuns.length,
    planBadgeCount,
  };
}
