import type { BacklogItem } from '../contracts/backlog.js';
import type { QueueItem, QueueRestoreTrigger } from '../contracts/dispatch.js';
import type { SlotStatus } from '../contracts/slots.js';
import type { WorkGraphProjection, WorkNode } from '../contracts/work-graph.js';
import type { RunListRow } from '../runs/list-row.js';
import { DEFAULT_EXECUTION_PLAN_TAB, type PlanViewTab } from '../surfaces/view-links-schema.js';

import type { ParkedRunCategory } from './execution-plan.js';

export type ExecutionPlanTab = PlanViewTab;

export { DEFAULT_EXECUTION_PLAN_TAB };

export interface ExecutionPlanTabOption {
  id: ExecutionPlanTab;
  label: string;
}

export const EXECUTION_PLAN_TABS: readonly ExecutionPlanTabOption[] = [
  { id: 'graph', label: 'Graph' },
  { id: 'queue', label: 'Queue' },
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

export type MultiGraphNodeStatusTone = 'ok' | 'warn' | 'fail' | 'muted';

export interface MultiGraphNodePill {
  id: string;
  title: string;
  status: string;
  tone: MultiGraphNodeStatusTone;
  kind: WorkNode['kind'];
}

export type MultiGraphOverviewGroupKind = 'active' | 'planning' | 'settled';

export interface MultiGraphOverviewCard {
  graph: WorkGraphProjection;
  group: MultiGraphOverviewGroupKind;
  totalNodes: number;
  edgeCount: number;
  doneNodes: number;
  activeNodes: number;
  blockedNodes: number;
  attentionNodes: number;
  progressPercent: number;
  nodePills: MultiGraphNodePill[];
  hiddenNodeCount: number;
}

export interface MultiGraphOverviewGroup {
  kind: MultiGraphOverviewGroupKind;
  label: string;
  cards: MultiGraphOverviewCard[];
}

export interface MultiGraphOverviewModel {
  totalCount: number;
  activeCount: number;
  planningCount: number;
  settledCount: number;
  groups: MultiGraphOverviewGroup[];
  cards: MultiGraphOverviewCard[];
}

export function isLiveWorkGraphStatus(status: string): boolean {
  return (
    status === 'active' ||
    status === 'running' ||
    status === 'waiting' ||
    status === 'needs-attention'
  );
}

/** Resolve the effective local work-graph project inside the active global project scope. */
export function resolveEffectiveWorkGraphProject(
  globalProjects: readonly string[],
  localProject?: string | null,
): string | null {
  const trimmed = localProject?.trim() ?? '';
  if (!trimmed) return null;
  if (globalProjects.length > 0 && !globalProjects.includes(trimmed)) return null;
  return trimmed;
}

/** Shared project-scope filter used by Plan header counts, Command Center canvas, and Companion. */
export function filterWorkGraphsByProjectScope(
  graphs: readonly WorkGraphProjection[],
  globalProjects: readonly string[],
  localProject?: string | null,
): WorkGraphProjection[] {
  const effectiveLocal = resolveEffectiveWorkGraphProject(globalProjects, localProject);
  return graphs.filter((entry) => {
    if (globalProjects.length > 0 && !globalProjects.includes(entry.graph.project)) return false;
    if (effectiveLocal && entry.graph.project !== effectiveLocal) return false;
    return true;
  });
}

function groupForStatus(status: string): MultiGraphOverviewGroupKind {
  if (isLiveWorkGraphStatus(status)) return 'active';
  return status === 'planning' || status === 'paused' ? 'planning' : 'settled';
}

function pillTone(status: string): MultiGraphNodeStatusTone {
  if (status === 'succeeded' || status === 'done' || status === 'ready') return 'ok';
  if (status === 'failed' || status === 'needs-attention') return 'fail';
  if (
    status === 'running' ||
    status === 'queued' ||
    status === 'waiting' ||
    status === 'gated' ||
    status === 'dispatching'
  ) {
    return 'warn';
  }
  return 'muted';
}

export function buildMultiGraphOverview(params: {
  graphs: readonly WorkGraphProjection[];
  backlogItems?: readonly BacklogItem[];
  maxNodePills?: number;
}): MultiGraphOverviewModel {
  const maxPills = Math.max(1, params.maxNodePills ?? 6);
  const byId = new Map((params.backlogItems ?? []).map((item) => [item.id, item]));
  const rank: Record<MultiGraphOverviewGroupKind, number> = { active: 0, planning: 1, settled: 2 };
  const cards: MultiGraphOverviewCard[] = params.graphs
    .map((projection) => {
      let doneNodes = 0;
      let activeNodes = 0;
      let blockedNodes = 0;
      let attentionNodes = 0;
      for (const n of projection.nodes) {
        if (n.status === 'succeeded' || n.status === 'skipped') doneNodes += 1;
        else if (n.status === 'running' || n.status === 'ready' || n.status === 'queued')
          activeNodes += 1;
        else if (n.status === 'waiting' || n.status === 'gated') blockedNodes += 1;
        else if (n.status === 'failed' || n.status === 'needs-attention') attentionNodes += 1;
      }
      const totalNodes = projection.nodes.length;
      const ordered = [...projection.nodes].sort(
        (a, b) => (a.laneOrder ?? 1e9) - (b.laneOrder ?? 1e9),
      );
      const nodePills: MultiGraphNodePill[] = ordered.slice(0, maxPills).map((n) => ({
        id: n.id,
        title:
          n.kind === 'reference'
            ? n.reference?.title?.trim() || n.reference?.ref?.trim() || n.id
            : n.backlogItemId
              ? byId.get(n.backlogItemId)?.title || n.backlogItemId
              : n.id,
        status: n.status,
        tone: pillTone(n.status),
        kind: n.kind,
      }));
      return {
        graph: projection,
        group: groupForStatus(projection.graph.status),
        totalNodes,
        edgeCount: projection.edges.length,
        doneNodes,
        activeNodes,
        blockedNodes,
        attentionNodes,
        progressPercent: totalNodes ? Math.round((doneNodes / totalNodes) * 100) : 0,
        nodePills,
        hiddenNodeCount: Math.max(0, totalNodes - nodePills.length),
      };
    })
    .sort(
      (a, b) =>
        rank[a.group] - rank[b.group] ||
        b.graph.graph.updatedAt.localeCompare(a.graph.graph.updatedAt) ||
        a.graph.graph.id.localeCompare(b.graph.graph.id),
    );
  const buckets: [MultiGraphOverviewGroupKind, string][] = [
    ['active', 'Active & Live Plans'],
    ['planning', 'Planning & Paused'],
    ['settled', 'Settled Plans'],
  ];
  const groups = buckets
    .map(([kind, label]) => ({ kind, label, cards: cards.filter((c) => c.group === kind) }))
    .filter((g) => g.cards.length > 0);
  return {
    totalCount: cards.length,
    activeCount: cards.filter((c) => c.group === 'active').length,
    planningCount: cards.filter((c) => c.group === 'planning').length,
    settledCount: cards.filter((c) => c.group === 'settled').length,
    groups,
    cards,
  };
}
