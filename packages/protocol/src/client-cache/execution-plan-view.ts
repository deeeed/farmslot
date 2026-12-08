import type { QueueItem, QueueRestoreTrigger } from '../contracts/dispatch.js';
import type { SlotStatus } from '../contracts/slots.js';
import type { RunListRow } from '../runs/list-row.js';

import type { ParkedRunCategory } from './execution-plan.js';

export type ExecutionPlanTab = 'queue' | 'graph' | 'ideas';

export interface ExecutionPlanTabOption {
  id: ExecutionPlanTab;
  label: string;
}

export const EXECUTION_PLAN_TABS: readonly ExecutionPlanTabOption[] = [
  { id: 'queue', label: 'Queue' },
  { id: 'graph', label: 'Graph' },
  { id: 'ideas', label: 'Ideas' },
];

export function isExecutionPlanTab(value: string | null | undefined): value is ExecutionPlanTab {
  return value === 'queue' || value === 'graph' || value === 'ideas';
}

export function parseAfkModePreference(raw: string | null | undefined): boolean {
  return raw === '1' || raw === 'true';
}

export function serializeAfkModePreference(enabled: boolean): string {
  return enabled ? '1' : '0';
}

export interface FilteredPlanMultiplexerInputs {
  slots: SlotStatus[];
  runs: RunListRow[];
  queueItems: QueueItem[];
}

/**
 * Filter slots, runs, and queue items by selected projects and machines so
 * Command Center and Companion compute identical slot-multiplexer scopes.
 */
export function filterPlanMultiplexerInputs(params: {
  slots: readonly SlotStatus[];
  runs: readonly RunListRow[];
  queueItems: readonly QueueItem[];
  projects: readonly string[];
  machines: readonly string[];
}): FilteredPlanMultiplexerInputs {
  const projectSet = params.projects.length > 0 ? new Set(params.projects) : null;
  const machineSet = params.machines.length > 0 ? new Set(params.machines) : null;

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

export function formatPlanSpendUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '$0.00';
  return `$${amount.toFixed(2)}`;
}

export function formatQueueRestoreTriggerLabel(
  trigger: QueueRestoreTrigger | null | undefined,
): string {
  switch (trigger) {
    case 'ci-failed':
      return 'CI failed';
    case 'decision-resolved':
      return 'Decision resolved';
    case 'review-feedback':
      return 'Review feedback';
    case 'upstream-unblocked':
      return 'Upstream unblocked';
    case 'restack':
      return 'Stack restack';
    case 'retarget-base':
      return 'Retarget base';
    case 'manual':
      return 'Manual';
    default:
      return 'Restore';
  }
}

export function formatParkedRunCategoryLabel(category: ParkedRunCategory): string {
  switch (category) {
    case 'detachedCiWatch':
      return 'Detached CI';
    case 'needsDecision':
      return 'Needs Decision';
    case 'paused':
      return 'Paused';
  }
}
