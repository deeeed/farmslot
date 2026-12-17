import {
  type BacklogItem,
  buildMultiGraphOverview,
  DEFAULT_EXECUTION_PLAN_TAB,
  EXECUTION_PLAN_TABS,
  type ExecutionPlanTab,
  type ExecutionPlanTabOption,
  filterPlanMultiplexerInputs,
  filterWorkGraphsByProjectScope,
  formatParkedRunCategoryLabel,
  formatPlanSpendUsd,
  formatQueueRestoreTriggerLabel,
  type MultiGraphOverviewCard,
  type MultiGraphOverviewModel,
  type ParkedRunSummary,
  parseAfkModePreference,
  type QueueItem,
  type RoadmapItem,
  type RunListRow,
  serializeAfkModePreference,
  type SlotMultiplexerSummary,
  type SlotStatus,
  viewChoiceField,
  viewNullableTextField,
  type WorkGraphProjection,
} from '@farmslot/protocol';

export type PlanSegment = ExecutionPlanTab;

export const PLAN_TAB_FIELD = viewChoiceField<PlanSegment>('tab', DEFAULT_EXECUTION_PLAN_TAB, [
  'graph',
  'queue',
  'ideas',
]);

export const PLAN_GRAPH_FIELD = viewNullableTextField('graph');

export const COMPANION_MAX_NODE_PILLS = 4;

export function buildCompanionGraphOverview(params: {
  graphs: readonly WorkGraphProjection[];
  selectedProjects: readonly string[];
  backlogItems: readonly BacklogItem[];
}): MultiGraphOverviewModel {
  const scoped = filterWorkGraphsByProjectScope(params.graphs, params.selectedProjects);
  return buildMultiGraphOverview({
    graphs: scoped,
    backlogItems: params.backlogItems,
    maxNodePills: COMPANION_MAX_NODE_PILLS,
  });
}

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
  | { kind: 'work-graph'; card: MultiGraphOverviewCard }
  | { kind: 'roadmap-item'; item: RoadmapItem }
  | { kind: 'loading'; id: string }
  | { kind: 'empty'; id: string; message: string };

export type PlanSegmentOption = ExecutionPlanTabOption;

export const PLAN_SEGMENTS: readonly PlanSegmentOption[] = EXECUTION_PLAN_TABS;

export const COMPANION_AFK_MODE_KEY = '@farmslot:planAfkMode';

export const parseCompanionAfkMode = parseAfkModePreference;

export const serializeCompanionAfkMode = serializeAfkModePreference;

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
  return filterPlanMultiplexerInputs({
    slots: params.slots,
    runs: params.runs,
    queueItems: params.queueItems,
    projects: params.selectedProjects,
    machines: params.selectedMachines,
  });
}

export const formatCompanionSpend = formatPlanSpendUsd;

export const companionRestoreTriggerLabel = formatQueueRestoreTriggerLabel;

export const companionParkedCategoryLabel = formatParkedRunCategoryLabel;

export function buildPlanListItems(params: {
  segment: PlanSegment;
  summary: Pick<SlotMultiplexerSummary, 'restorePending' | 'queuedDispatches' | 'parkedRuns'>;
  backlogItems: readonly BacklogItem[];
  backlogLoading: boolean;
  graphCards: readonly MultiGraphOverviewCard[];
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
    } else if (params.graphCards.length === 0) {
      items.push({ kind: 'empty', id: 'graphs', message: 'No work graphs in this scope.' });
    } else {
      for (const card of params.graphCards) {
        items.push({ kind: 'work-graph', card });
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
      return `graph:${item.card.graph.graph.id}`;
    case 'roadmap-item':
      return `roadmap:${item.item.id}`;
    case 'loading':
      return `loading:${item.id}`;
    case 'empty':
      return `empty:${item.id}`;
  }
}
