import type {
  TmuxWorkerNodeResult,
  TmuxWorkerSummary,
  TmuxWorkerWatchEntry,
} from '@farmslot/protocol';

import type { SegmentedControlOption } from '../../components/ui/segmented-control-model';
import type {
  SessionListItem,
  SessionStatusTone,
  SessionTransportFilter,
  WorkerPaneFilter,
} from '../../lib/sessions-screen';
import { tmuxWorkerTitle } from '../../lib/tmux-workers';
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

export function buildTransportFilterOptions(
  transportFilter: SessionTransportFilter,
  counts: Readonly<Record<SessionTransportFilter, number>>,
): readonly SegmentedControlOption<SessionTransportFilter>[] {
  const showNativeCounts = transportFilter !== 'tmux';
  return [
    {
      value: 'all',
      label: showNativeCounts ? `All ${counts.all}` : 'All',
      testID: 'sessions-filter-all',
    },
    {
      value: 'native',
      label: showNativeCounts ? `Chat ${counts.native}` : 'Chat',
      icon: 'chatbubble-outline',
      testID: 'sessions-filter-native',
    },
    {
      value: 'tmux',
      label: `Tmux ${counts.tmux}`,
      testID: 'sessions-filter-tmux',
    },
  ];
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
  if (item.type === 'copilot-pinned') return 'copilot-pinned';
  if (item.type === 'native-header') return 'native-header';
  if (item.type === 'native-group') return `native-group:${item.key}`;
  if (item.type === 'native-session') {
    return `native:${item.session.executionNodeId}:${item.session.id}`;
  }
  if (item.type === 'watch-header') return 'watch-header';
  if (item.type === 'orchestrator-watch') return `orchestrator-watch:${item.entry.item.id}`;
  if (item.type === 'watch-entry') return `watch:${item.entry.id}`;
  if (item.type === 'header') return `node:${item.node.nodeId}`;
  if (item.type === 'window') return `window:${item.windowKey}`;
  return `worker:${item.worker.ref.nodeId}:${item.worker.ref.target}:${index}`;
}
