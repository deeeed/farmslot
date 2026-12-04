import type {
  ParkedRunCategory,
  QueueItem,
  QueueRestoreTrigger,
  RunListRow,
  SlotStatus,
} from '@farmslot/protocol';

import type { GlobalFilters } from '../../state.js';
import type { ShellRoute } from '../app-shell-nav-model.js';

export type ExecutionPlanTab = 'queue' | 'graph' | 'ideas';

export interface ExecutionPlanTabItem {
  id: ExecutionPlanTab;
  label: string;
}

export const EXECUTION_PLAN_TABS: readonly ExecutionPlanTabItem[] = [
  { id: 'queue', label: 'Queue' },
  { id: 'graph', label: 'Graph' },
  { id: 'ideas', label: 'Ideas' },
];

export const OVERNIGHT_MODE_STORAGE_KEY = 'farmslot:plan-overnight-mode';

export function isExecutionPlanTab(value: string | null | undefined): value is ExecutionPlanTab {
  return value === 'queue' || value === 'graph' || value === 'ideas';
}

export function parseOvernightModePreference(raw: string | null | undefined): boolean {
  return raw === '1' || raw === 'true';
}

export function serializeOvernightModePreference(enabled: boolean): string {
  return enabled ? '1' : '0';
}

export function resolveExecutionPlanTabFromRoute(
  route: ShellRoute,
  hashQuery: string,
): ExecutionPlanTab {
  if (route === 'work-graphs') return 'graph';
  if (route === 'roadmap') return 'ideas';
  if (route === 'backlog') return 'queue';
  const params = new URLSearchParams(hashQuery);
  const requested = params.get('tab');
  return isExecutionPlanTab(requested) ? requested : 'queue';
}

export interface FilteredMultiplexerInputs {
  slots: SlotStatus[];
  runs: RunListRow[];
  queueItems: QueueItem[];
}

export function filterMultiplexerInputs(params: {
  slots: readonly SlotStatus[];
  runs: readonly RunListRow[];
  queueItems: readonly QueueItem[];
  globalFilters: GlobalFilters;
}): FilteredMultiplexerInputs {
  const { projects, machines } = params.globalFilters;
  const projectSet = projects.length > 0 ? new Set(projects) : null;
  const machineSet = machines.length > 0 ? new Set(machines) : null;

  const slotMachineById = new Map<string, string>();
  for (const slot of params.slots) {
    slotMachineById.set(slot.slot, slot.machine);
  }

  const slots = params.slots.filter((slot) => {
    if (projectSet && !projectSet.has(slot.project)) return false;
    if (machineSet && !machineSet.has(slot.machine)) return false;
    return true;
  });

  const runs = params.runs.filter((run) => {
    if (projectSet && !projectSet.has(run.project)) return false;
    if (machineSet) {
      const machine =
        run.park?.machine ??
        run.reviewWorkspace?.machine ??
        (run.slotId ? slotMachineById.get(run.slotId) : undefined);
      if (machine && !machineSet.has(machine)) return false;
    }
    return true;
  });

  const queueItems = params.queueItems.filter((item) => {
    if (projectSet && !projectSet.has(item.project)) return false;
    if (machineSet) {
      const machine =
        item.restoreMachineId ??
        item.reviewWorkspaceTarget?.machine ??
        (item.slotId ? slotMachineById.get(item.slotId) : undefined);
      if (machine && !machineSet.has(machine)) return false;
    }
    return true;
  });

  return { slots, runs, queueItems };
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

export function formatSpendUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '$0.00';
  return `$${amount.toFixed(2)}`;
}

export function restoreTriggerLabel(trigger: QueueRestoreTrigger | null | undefined): string {
  switch (trigger) {
    case 'ci-failed':
      return 'CI failed';
    case 'decision-resolved':
      return 'Decision resolved';
    case 'review-feedback':
      return 'Review feedback';
    case 'upstream-unblocked':
      return 'Upstream unblocked';
    case 'manual':
      return 'Manual';
    default:
      return 'Restore';
  }
}

export function parkedCategoryLabel(category: ParkedRunCategory): string {
  switch (category) {
    case 'detachedCiWatch':
      return 'Detached CI';
    case 'needsDecision':
      return 'Needs Decision';
    case 'paused':
      return 'Paused';
  }
}
