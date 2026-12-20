import {
  type TmuxWorkerNodeResult,
  type TmuxWorkerSummary,
  type TmuxWorkerWatchEntry,
  WORKBENCH_FACET_LABELS,
  WORKBENCH_FACETS,
  WORKBENCH_KIND_FILTERS,
  type WorkbenchFacet,
  type WorkbenchFacetCounts,
  type WorkbenchKindFilter,
} from '@farmslot/protocol';

import type { SegmentedControlOption } from '../../components/ui/segmented-control-model';
import type { SessionStatusTone, WorkerPaneFilter } from '../../lib/sessions-screen';
import { tmuxWorkerTitle } from '../../lib/tmux-workers';
import type { SessionListItem } from '../../lib/workbench-sessions';
import type { WatchlistStatusTone } from '../../store/watchlist-model';

export type TmuxWorkerItem = Extract<SessionListItem, { type: 'worker' }>;

export interface WorkerPaneCounts {
  adhoc: number;
  all: number;
  farmslot: number;
}

export function isFarmslotWorker(worker: TmuxWorkerSummary): boolean {
  return Boolean(worker.linkedSlotId || worker.linkedRunId || worker.linkedFamilyId);
}

export function isFarmslotWatchEntry(entry: TmuxWorkerWatchEntry): boolean {
  return entry.worker
    ? isFarmslotWorker(entry.worker)
    : Boolean(entry.item.linkedSlotId || entry.item.linkedRunId || entry.item.linkedFamilyId);
}

export function workerMatchesFilter(worker: TmuxWorkerSummary, filter: WorkerPaneFilter): boolean {
  if (filter === 'all') return true;
  const farmslot = isFarmslotWorker(worker);
  return filter === 'farmslot' ? farmslot : !farmslot;
}

export function watchEntryMatchesFilter(
  entry: TmuxWorkerWatchEntry,
  filter: WorkerPaneFilter,
): boolean {
  if (filter === 'all') return true;
  const farmslot = isFarmslotWatchEntry(entry);
  return filter === 'farmslot' ? farmslot : !farmslot;
}

export function filterNodesByWorkerPane(
  nodes: readonly TmuxWorkerNodeResult[],
  filter: WorkerPaneFilter,
): TmuxWorkerNodeResult[] {
  return nodes
    .map((node) => ({
      ...node,
      workers: node.workers.filter((worker) => workerMatchesFilter(worker, filter)),
    }))
    .filter((node) => !node.ok || node.workers.length > 0);
}

export function countWorkerPanes(workers: readonly TmuxWorkerSummary[]): WorkerPaneCounts {
  const farmslot = workers.filter(isFarmslotWorker).length;
  return {
    adhoc: workers.length - farmslot,
    all: workers.length,
    farmslot,
  };
}

export function normalizeBadgeTone(
  tone: SessionStatusTone | WatchlistStatusTone,
): SessionStatusTone {
  if (tone === 'running' || tone === 'ok') return 'ok';
  if (tone === 'warn' || tone === 'fail') return 'warn';
  return 'muted';
}

export function formatWorkerRowTitle(item: TmuxWorkerItem): string {
  const { worker } = item;
  if (item.role === 'primary') return tmuxWorkerTitle(worker);
  const window = worker.ref.window ?? '0';
  const pane = worker.ref.pane ?? '0';
  const paneLabel = `${window}:${pane}`;
  const windowName = worker.ref.windowName;
  const command = worker.command;
  if (windowName) {
    return `${windowName} · ${command ?? `pane ${paneLabel}`}`;
  }
  return worker.title || command || `pane ${paneLabel}`;
}

export function formatSiblingExpandLabel(expanded: boolean, siblingCount: number): string {
  const verb = expanded ? 'Hide' : 'Show';
  const noun = siblingCount === 1 ? 'pane' : 'panes';
  return `${verb} ${siblingCount} other ${noun}`;
}

/** A facet says how many rows it holds only when the read on screen counted them. */
export function buildFacetOptions(
  counts: Readonly<Partial<WorkbenchFacetCounts>>,
): readonly SegmentedControlOption<WorkbenchFacet>[] {
  return WORKBENCH_FACETS.map((value) => {
    const label = WORKBENCH_FACET_LABELS[value];
    const count = counts[value];
    return {
      value,
      label: count === undefined ? label : `${label} ${count}`,
      testID: `sessions-filter-${value}`,
    };
  });
}

const KIND_LABELS: Readonly<Record<WorkbenchKindFilter, string>> = {
  all: 'Any kind',
  run: 'Runs',
  native: 'Chats',
  terminal: 'Tmux',
};

export const KIND_OPTIONS: readonly SegmentedControlOption<WorkbenchKindFilter>[] =
  WORKBENCH_KIND_FILTERS.map((value) => ({
    value,
    label: KIND_LABELS[value],
    testID: `sessions-kind-${value}`,
  }));

/** Runs, Chats and Tmux each hold one kind; the kind row shows where it narrows something. */
export function showsKindFilter(facet: WorkbenchFacet, kind: WorkbenchKindFilter): boolean {
  return kind !== 'all' || facet === 'needs-you' || facet === 'holding-device';
}

export function buildWorkerFilterOptions(
  counts: Readonly<WorkerPaneCounts>,
): readonly SegmentedControlOption<WorkerPaneFilter>[] {
  return [
    {
      value: 'adhoc',
      label: `Non-Farmslot ${counts.adhoc}`,
    },
    {
      value: 'farmslot',
      label: `Farmslot ${counts.farmslot}`,
    },
    {
      value: 'all',
      label: `All tmux ${counts.all}`,
    },
  ];
}

export function sessionItemType(item: SessionListItem): SessionListItem['type'] {
  return item.type;
}

export function sessionItemKeyExtractor(item: SessionListItem, index: number): string {
  if (item.type === 'session-group') return `group:${item.key}`;
  if (item.type === 'session') return item.record.key;
  if (item.type === 'orchestrator-watch') return `orchestrator-watch:${item.entry.item.id}`;
  if (item.type === 'watch-entry') return `watch:${item.entry.id}`;
  if (item.type === 'header') return `node:${item.node.nodeId}`;
  if (item.type === 'window') return `window:${item.windowKey}`;
  if (item.type === 'worker') {
    return `worker:${item.worker.ref.nodeId}:${item.worker.ref.target}:${index}`;
  }
  return item.type;
}
