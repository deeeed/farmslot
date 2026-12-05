import type {
  BacklogItem,
  ParkedRunCategory,
  ParkedRunSummary,
  QueueItem,
  QueueRestoreTrigger,
  RoadmapItem,
  RunListRow,
  SlotMultiplexerSummary,
  SlotStatus,
  WorkGraphProjection,
} from '@farmslot/protocol';

export type PlanSegment = 'queue' | 'graph' | 'ideas';

export type PlanListItem =
  | { kind: 'segment-bar' }
  | { kind: 'read-status'; segment: PlanSegment }
  | {
      kind: 'section-header';
      id: string;
      title: string;
      tone?: 'default' | 'warn';
      showCreateBacklog?: boolean;
    }
  | { kind: 'restore-item'; item: QueueItem }
  | { kind: 'queue-item'; item: QueueItem }
  | { kind: 'parked-run'; run: ParkedRunSummary }
  | { kind: 'backlog-item'; item: BacklogItem }
  | { kind: 'work-graph'; projection: WorkGraphProjection }
  | { kind: 'roadmap-item'; item: RoadmapItem }
  | { kind: 'loading'; id: string }
  | { kind: 'empty'; id: string; message: string };

export interface PlanSegmentOption {
  id: PlanSegment;
  label: string;
}

export const PLAN_SEGMENTS: readonly PlanSegmentOption[] = [
  { id: 'queue', label: 'Queue' },
  { id: 'graph', label: 'Graph' },
  { id: 'ideas', label: 'Ideas' },
];

export const COMPANION_AFK_MODE_KEY = '@farmslot:planAfkMode';

export function parseCompanionAfkMode(raw: string | null | undefined): boolean {
  return raw === '1' || raw === 'true';
}

export function serializeCompanionAfkMode(enabled: boolean): string {
  return enabled ? '1' : '0';
}

export function filterCompanionPlanInputs(params: {
  slots: readonly SlotStatus[];
  runs: readonly RunListRow[];
  queueItems: readonly QueueItem[];
  selectedProjects: readonly string[];
  selectedMachines: readonly string[];
}): {
  slots: SlotStatus[];
  runs: RunListRow[];
  queueItems: QueueItem[];
} {
  const projectSet = params.selectedProjects.length > 0 ? new Set(params.selectedProjects) : null;
  const machineSet = params.selectedMachines.length > 0 ? new Set(params.selectedMachines) : null;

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

export function formatCompanionSpend(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '$0.00';
  return `$${amount.toFixed(2)}`;
}

export function companionRestoreTriggerLabel(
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
    case 'manual':
      return 'Manual';
    default:
      return 'Restore';
  }
}

export function companionParkedCategoryLabel(category: ParkedRunCategory): string {
  switch (category) {
    case 'detachedCiWatch':
      return 'Detached CI';
    case 'needsDecision':
      return 'Needs Decision';
    case 'paused':
      return 'Paused';
  }
}

export function buildPlanListItems(params: {
  segment: PlanSegment;
  summary: Pick<SlotMultiplexerSummary, 'restorePending' | 'queuedDispatches' | 'parkedRuns'>;
  backlogItems: readonly BacklogItem[];
  backlogLoading: boolean;
  workGraphs: readonly WorkGraphProjection[];
  graphsLoading: boolean;
  roadmapItems: readonly RoadmapItem[];
  roadmapLoading: boolean;
}): PlanListItem[] {
  const items: PlanListItem[] = [
    { kind: 'segment-bar' },
    { kind: 'read-status', segment: params.segment },
  ];

  if (params.segment === 'queue') {
    if (params.summary.restorePending.length > 0) {
      items.push({
        kind: 'section-header',
        id: 'restore-pending',
        title: `Restore Pending (${params.summary.restorePending.length})`,
        tone: 'warn',
      });
      for (const item of params.summary.restorePending) {
        items.push({ kind: 'restore-item', item });
      }
    }

    if (params.summary.queuedDispatches.length > 0) {
      items.push({
        kind: 'section-header',
        id: 'queued-dispatches',
        title: `Queued Dispatches (${params.summary.queuedDispatches.length})`,
      });
      for (const item of params.summary.queuedDispatches) {
        items.push({ kind: 'queue-item', item });
      }
    }

    if (params.summary.parkedRuns.total > 0) {
      items.push({
        kind: 'section-header',
        id: 'parked-runs',
        title: `Parked Runs — 0 Slots (${params.summary.parkedRuns.total})`,
      });
      for (const run of params.summary.parkedRuns.all) {
        items.push({ kind: 'parked-run', run });
      }
    }

    items.push({
      kind: 'section-header',
      id: 'backlog',
      title: `Backlog (${params.backlogItems.length})`,
      showCreateBacklog: true,
    });
    if (params.backlogLoading) {
      items.push({ kind: 'loading', id: 'backlog' });
    } else if (params.backlogItems.length === 0) {
      items.push({
        kind: 'empty',
        id: 'backlog',
        message: 'No active backlog items in this scope.',
      });
    } else {
      for (const item of params.backlogItems) {
        items.push({ kind: 'backlog-item', item });
      }
    }
    return items;
  }

  if (params.segment === 'graph') {
    if (params.graphsLoading) {
      items.push({ kind: 'loading', id: 'graphs' });
    } else if (params.workGraphs.length === 0) {
      items.push({ kind: 'empty', id: 'graphs', message: 'No work graphs in this scope.' });
    } else {
      for (const projection of params.workGraphs) {
        items.push({ kind: 'work-graph', projection });
      }
    }
    return items;
  }

  if (params.roadmapLoading) {
    items.push({ kind: 'loading', id: 'roadmap' });
  } else if (params.roadmapItems.length === 0) {
    items.push({ kind: 'empty', id: 'roadmap', message: 'No roadmap ideas in this scope.' });
  } else {
    for (const item of params.roadmapItems) {
      items.push({ kind: 'roadmap-item', item });
    }
  }
  return items;
}

export function planListItemKey(item: PlanListItem): string {
  switch (item.kind) {
    case 'segment-bar':
      return 'segment-bar';
    case 'read-status':
      return `read-status:${item.segment}`;
    case 'section-header':
      return `section:${item.id}`;
    case 'restore-item':
      return `restore:${item.item.id}`;
    case 'queue-item':
      return `queue:${item.item.id}`;
    case 'parked-run':
      return `parked:${item.run.runId}`;
    case 'backlog-item':
      return `backlog:${item.item.id}`;
    case 'work-graph':
      return `graph:${item.projection.graph.id}`;
    case 'roadmap-item':
      return `roadmap:${item.item.id}`;
    case 'loading':
      return `loading:${item.id}`;
    case 'empty':
      return `empty:${item.id}`;
  }
}
