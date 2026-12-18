import {
  buildMultiGraphOverview,
  DEFAULT_EXECUTION_PLAN_TAB,
  EXECUTION_PLAN_TABS,
  type ExecutionPlanTab,
  type ExecutionPlanTabOption,
  type FilteredPlanMultiplexerInputs,
  filterPlanMultiplexerInputs,
  filterWorkGraphsByProjectScope,
  formatParkedRunCategoryLabel,
  formatPlanSpendUsd,
  formatQueueRestoreTriggerLabel,
  isExecutionPlanTab,
  isLiveWorkGraphStatus,
  type QueueItem,
  resolveEffectiveWorkGraphProject,
  type RunListRow,
  type SlotStatus,
} from '@farmslot/protocol';
import { resolvePlanTabFromParams } from '@farmslot/protocol/surfaces/view-links';

import type { GlobalFilters } from '../../state.js';
import type { ShellRoute } from '../app-shell-nav-model.js';

export type { ExecutionPlanTab };
export type ExecutionPlanTabItem = ExecutionPlanTabOption;
export {
  buildMultiGraphOverview,
  DEFAULT_EXECUTION_PLAN_TAB,
  EXECUTION_PLAN_TABS,
  filterWorkGraphsByProjectScope,
  isExecutionPlanTab,
  isLiveWorkGraphStatus,
  resolveEffectiveWorkGraphProject,
  resolvePlanTabFromParams,
};

/** `#plan` graph tab focused on the goal's graph (where the goal bar lives). */
export function afkGoalBarHash(graphId: string | undefined): string {
  const params = new URLSearchParams({ tab: 'graph' });
  if (graphId) params.set('graph', graphId);
  return `#plan?${params.toString()}`;
}

export function resolveExecutionPlanTabFromRoute(
  _route: ShellRoute,
  hashQuery: string,
): ExecutionPlanTab {
  return resolvePlanTabFromParams(new URLSearchParams(hashQuery), DEFAULT_EXECUTION_PLAN_TAB);
}

export type FilteredMultiplexerInputs = FilteredPlanMultiplexerInputs;

export function filterMultiplexerInputs(params: {
  slots: readonly SlotStatus[];
  runs: readonly RunListRow[];
  queueItems: readonly QueueItem[];
  globalFilters: GlobalFilters;
}): FilteredMultiplexerInputs {
  return filterPlanMultiplexerInputs({
    slots: params.slots,
    runs: params.runs,
    queueItems: params.queueItems,
    projects: params.globalFilters.projects,
    machines: params.globalFilters.machines,
  });
}

export function formatElapsedCompact(elapsedMs: number | null): string {
  if (elapsedMs === null || !Number.isFinite(elapsedMs) || elapsedMs < 0) return '';
  const totalMinutes = Math.floor(elapsedMs / 60_000);
  if (totalMinutes < 1) return '<1m';
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}h ${String(minutes).padStart(2, '0')}m`;
}

export const formatSpendUsd = formatPlanSpendUsd;

export const restoreTriggerLabel = formatQueueRestoreTriggerLabel;

export const parkedCategoryLabel = formatParkedRunCategoryLabel;
