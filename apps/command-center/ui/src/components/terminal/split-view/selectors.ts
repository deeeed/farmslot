import type {
  RunListRow,
  SlotStatus,
  TmuxWorkerSummary,
  TmuxWorkerWatchEntry,
} from '@farmslot/protocol';
import { hasUnsettledRunExecution } from '@farmslot/protocol';

import { getResourceCache } from '../../../resource-cache.js';
import { getState } from '../../../state.js';
import { parseHashRoute } from '../../../utils/url-state.js';
import {
  encodeNativePaneKey,
  filterSlotsByGlobalFilters,
  isFarmslotWatchEntry,
  isFarmslotWorker,
  isSessionsRoute,
  layoutCapacity,
  type LayoutMode,
  type NativeSessionPaneRef,
  reconcileTerminalWatchlist,
  selectWorkspaceRuns,
  type TerminalPane,
  watchEntryDescription,
  watchEntryTitle,
  workerDescription,
  type WorkerPaneFilter,
  workerTitle,
} from '../split-view-model.js';

import type { AttentionLookupContext, NativeSessionActivityHint } from './attention-model.js';
import type { TerminalSplitViewHost } from './types.js';

export function isOnSessionsRoute(): boolean {
  if (typeof location === 'undefined') return true;
  const { route, params } = parseHashRoute();
  return isSessionsRoute(route) && params.get('view') !== 'new';
}

export function applySlotFilters(host: TerminalSplitViewHost, slots: SlotStatus[]): SlotStatus[] {
  return filterSlotsByGlobalFilters(slots, host._globalFilters);
}

export function currentRunIdForSlot(slotId: string): string {
  return getState().fleet?.slots.find((slot) => slot.slot === slotId)?.currentRunId ?? '';
}

export function resolvedSplitLayout(
  layout: LayoutMode,
  paneCount: number,
): Exclude<LayoutMode, 'auto'> {
  if (layout !== 'auto') return layout;
  const n = paneCount || 1;
  if (n <= 1) return '1x1';
  if (n <= 2) return '2x1';
  if (n <= 4) return '2x2';
  if (n <= 6) return '3x2';
  return '4x2';
}

export function splitGridStyle(host: TerminalSplitViewHost, paneCount?: number): string {
  const effectiveCount = paneCount ?? (host._selectedSlots.filter(Boolean).length || 1);
  const layout = resolvedSplitLayout(host._layout, effectiveCount);
  switch (layout) {
    case '1x1':
      return 'grid-template-columns: 1fr; grid-template-rows: 1fr;';
    case '2x1':
      return 'grid-template-columns: 1fr 1fr; grid-template-rows: 1fr;';
    case '2x2':
      return 'grid-template-columns: 1fr 1fr; grid-template-rows: 1fr 1fr;';
    case '3x2':
      return 'grid-template-columns: 1fr 1fr 1fr; grid-template-rows: 1fr 1fr;';
    case '4x2':
      return 'grid-template-columns: repeat(4, 1fr); grid-template-rows: 1fr 1fr;';
  }
}

export function maxSplitSlots(host: TerminalSplitViewHost): number {
  return layoutCapacity(host._layout);
}

export function machineFilteredWorkers(host: TerminalSplitViewHost): TmuxWorkerSummary[] {
  const { machines } = host._globalFilters;
  return machines.length === 0
    ? host._tmuxWorkers
    : host._tmuxWorkers.filter((worker) => machines.includes(worker.ref.nodeId));
}

export function matchesWorkerSearch(search: string, text: string): boolean {
  return search
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .every((term) => text.toLowerCase().includes(term));
}

export function filteredWorkers(host: TerminalSplitViewHost): TmuxWorkerSummary[] {
  const workspaceIds = new Set(
    selectWorkspaceRuns(host._runs, host._globalFilters).map((run) => run.id),
  );
  return machineFilteredWorkers(host).filter((worker) => {
    if (worker.linkedRunId && workspaceIds.has(worker.linkedRunId)) return false;
    if (
      !matchesWorkerSearch(
        host._workerSearch,
        workerTitle(worker) + ' ' + workerDescription(worker),
      )
    )
      return false;
    if (host._workerPaneFilter === 'all') return true;
    const farmslot = isFarmslotWorker(worker);
    return host._workerPaneFilter === 'farmslot' ? farmslot : !farmslot;
  });
}

export function watchEntries(host: TerminalSplitViewHost): TmuxWorkerWatchEntry[] {
  return reconcileTerminalWatchlist(host._workerWatchItems, machineFilteredWorkers(host)).filter(
    (entry) => {
      if (
        !matchesWorkerSearch(
          host._workerSearch,
          watchEntryTitle(entry) + ' ' + watchEntryDescription(entry),
        )
      ) {
        return false;
      }
      if (host._workerPaneFilter === 'all') return true;
      const farmslot = isFarmslotWatchEntry(entry);
      return host._workerPaneFilter === 'farmslot' ? farmslot : !farmslot;
    },
  );
}

export function workerFilterCounts(host: TerminalSplitViewHost): Record<WorkerPaneFilter, number> {
  const workers = machineFilteredWorkers(host);
  const farmslot = workers.filter(isFarmslotWorker).length;
  return {
    adhoc: workers.length - farmslot,
    all: workers.length,
    farmslot,
  };
}

export function splitPaneKey(pane: TerminalPane): string {
  if (pane.type === 'native') return encodeNativePaneKey(pane.ref);
  if (pane.type === 'run') return `run:${pane.runId}`;
  if (pane.type === 'worker') return `worker:${pane.ref.nodeId}:${pane.ref.target}`;
  return `slot:${pane.slotId || pane.index}`;
}

export function readCachedNativeActivity(
  ref: Pick<NativeSessionPaneRef, 'sessionId' | 'executionNodeId'>,
): NativeSessionActivityHint | undefined {
  const data = getResourceCache()?.conversations?.peek?.({
    sessionId: ref.sessionId,
    executionNodeId: ref.executionNodeId,
  })?.data;
  if (!data) return undefined;
  return {
    pendingRequestsCount: data.pendingRequests?.length ?? 0,
    events: data.events,
    lastEventAt: data.lastEventAt,
  };
}

export function filteredActiveRuns(host: TerminalSplitViewHost): RunListRow[] {
  const { projects, machines } = host._globalFilters;
  const slots = getState().fleet?.slots ?? [];
  const slotMachine = new Map(slots.map((slot) => [slot.slot, slot.machine]));
  return host._runs.filter((run) => {
    if (!hasUnsettledRunExecution(run)) return false;
    if (projects.length > 0 && !projects.includes(run.project)) return false;
    if (machines.length > 0) {
      const machine =
        run.reviewWorkspace?.machine ?? (run.slotId ? slotMachine.get(run.slotId) : undefined);
      if (machine && !machines.includes(machine)) return false;
    }
    return true;
  });
}

export function buildAttentionLookupContext(host: TerminalSplitViewHost): AttentionLookupContext {
  return {
    slots: getState().fleet?.slots ?? [],
    runs: host._runs,
    nativeSessions: host._nativeSessions,
    copilotSession: host._copilotSession,
    tmuxWorkers: host._tmuxWorkers,
    nativeActivity: readCachedNativeActivity,
    nowMs: host._attentionNow,
  };
}
