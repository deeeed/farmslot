import type {
  CopilotStatusResult,
  NativeSessionListResult,
  RunListRow,
  TmuxWorkerListResult,
  TmuxWorkerSummary,
  TmuxWorkerWatchItem,
} from '@farmslot/protocol';
import { flattenTmuxWorkers, mergeRunsById, Methods } from '@farmslot/protocol';
import {
  nativeObservationQuery,
  resourceQuery,
  type ResourceQueryState,
} from '@farmslot/protocol/client-cache';

import { gateway } from '../../../gateway-client.js';
import { getResourceNativeOwnerId, getResourceWorkspaceKey } from '../../../resource-cache.js';
import { type AppState, getState } from '../../../state.js';
import {
  loadTerminalSplitPreferences,
  saveTerminalNativePanes,
  saveTerminalSplitPreferences,
  saveTerminalWatchlist,
} from '../../../utils/terminal-split-storage.js';
import { hashParams } from '../../../utils/url-state.js';
import { browserViewState, viewBinding, type ViewStateBinding } from '../../../utils/view-state.js';
import {
  encodeNativePaneUrlEntry,
  encodeWorkerTerminalRef,
  ensureLayoutFitsPanes,
  NATIVE_PANES_FIELD,
  parseWorkerRouteParam,
  reconcileNativePanesFromUrl,
  reconcileTerminalWatchlist,
  SHOW_CLOSED_NATIVE_FIELD,
  SHOW_IDLE_SHELLS_FIELD,
} from '../split-view-model.js';

import { applySlotFilters, isOnSessionsRoute } from './selectors.js';
import type { TerminalSplitViewHost } from './types.js';

export function createSplitViewDisplayBindings(host: TerminalSplitViewHost): ViewStateBinding[] {
  let previous = '';
  return [
    viewBinding(
      SHOW_CLOSED_NATIVE_FIELD,
      () => host._showClosedNative,
      (value) => {
        host._showClosedNative = value;
      },
    ),
    viewBinding(
      SHOW_IDLE_SHELLS_FIELD,
      () => host._showIdleShells,
      (value) => {
        host._showIdleShells = value;
      },
    ),
    {
      restore: (values) => {
        if (!isOnSessionsRoute()) return false;
        const entries = values.get(NATIVE_PANES_FIELD);
        const next = reconcileNativePanesFromUrl(entries, host._selectedNativeSessions);
        const nextSnapshot = JSON.stringify(next.map(encodeNativePaneUrlEntry));
        const changed =
          JSON.stringify(host._selectedNativeSessions.map(encodeNativePaneUrlEntry)) !==
          nextSnapshot;
        previous = nextSnapshot;
        if (entries.length > 0) {
          host._nativePanesRestoredFromUrl = true;
          host._layout = ensureLayoutFitsPanes(host._layout, next.length);
        }
        if (changed) {
          host._selectedNativeSessions = next;
          saveTerminalNativePanes(next);
          if (host.isConnected) syncNativeAndCopilotQueries(host);
        }
        return changed;
      },
      persist: (values) => {
        if (!isOnSessionsRoute()) return;
        const encoded = host._selectedNativeSessions.map(encodeNativePaneUrlEntry);
        const snapshot = JSON.stringify(encoded);
        if (snapshot !== previous) {
          previous = snapshot;
          values.set(NATIVE_PANES_FIELD, encoded);
        }
      },
    },
  ];
}

export function syncNativeAndCopilotQueries(host: TerminalSplitViewHost): void {
  if (host._transportFilter === 'tmux' && host._selectedNativeSessions.length === 0) {
    host.copilotQuery.setQuery(undefined);
    host.nativeSessionsQuery.setQuery(undefined);
    return;
  }
  host.copilotQuery.setQuery(resourceQuery<CopilotStatusResult>(Methods.COPILOT_STATUS, {}));
  const owner = getResourceNativeOwnerId();
  host.nativeSessionsQuery.setQuery(
    owner
      ? nativeObservationQuery<NativeSessionListResult>(Methods.NATIVE_SESSION_LIST, {}, owner)
      : undefined,
  );
}

export function loadSavedSplitView(host: TerminalSplitViewHost): void {
  const loaded = loadTerminalSplitPreferences({
    includeNativePanes: !host._nativePanesRestoredFromUrl,
  });
  if (loaded.selectedSlots !== undefined) host._selectedSlots = loaded.selectedSlots;
  host._selectedRuns = loaded.selectedRuns;
  host._selectedWorkers = loaded.selectedWorkers;
  if (loaded.selectedNativeSessions !== undefined) {
    host._selectedNativeSessions = loaded.selectedNativeSessions;
    if (
      !loaded.reset &&
      !host._nativePanesRestoredFromUrl &&
      host._selectedNativeSessions.length > 0 &&
      isOnSessionsRoute()
    ) {
      browserViewState.set(
        NATIVE_PANES_FIELD,
        host._selectedNativeSessions.map(encodeNativePaneUrlEntry),
        'replace',
      );
    }
  }
  host._workerWatchItems = loaded.workerWatchItems;
  if (loaded.workerPaneFilter !== undefined) host._workerPaneFilter = loaded.workerPaneFilter;
  if (loaded.transportFilter !== undefined) host._transportFilter = loaded.transportFilter;
  host._railWidth = loaded.rail.width;
  host._railCollapsed = loaded.rail.collapsed;
  if (loaded.layout !== undefined) host._layout = loaded.layout;
  host._sessionTints = loaded.sessionTints;
  if (!loaded.reset && host._selectedNativeSessions.length > 0) {
    host._layout = ensureLayoutFitsPanes(host._layout, host._selectedNativeSessions.length);
  }
}

export function applyRouteWorker(host: TerminalSplitViewHost): void {
  const params = hashParams();
  const routeWorker = parseWorkerRouteParam(params.get('worker'));
  if (!routeWorker) return;
  const preserveNativePanes =
    host._nativePanesRestoredFromUrl || NATIVE_PANES_FIELD.read(params).length > 0;
  host._selectedRuns = [];
  host._selectedSlots = [];
  host._selectedWorkers = [routeWorker];
  if (!preserveNativePanes) {
    host._selectedNativeSessions = [];
  }
  host._workerPaneFilter = 'all';
  host._transportFilter = 'all';
  host._layout = preserveNativePanes
    ? ensureLayoutFitsPanes(host._layout, 1 + host._selectedNativeSessions.length)
    : '1x1';
  saveSplitViewPreferences(host);
}

export function saveSplitViewPreferences(host: TerminalSplitViewHost): void {
  saveTerminalSplitPreferences({
    selectedRuns: host._selectedRuns,
    selectedSlots: host._selectedSlots,
    selectedWorkers: host._selectedWorkers,
    selectedNativeSessions: host._selectedNativeSessions,
    layout: host._layout,
    workerPaneFilter: host._workerPaneFilter,
    transportFilter: host._transportFilter,
  });
}

export function saveSplitViewWatchItems(
  host: TerminalSplitViewHost,
  items: TmuxWorkerWatchItem[],
): void {
  host._workerWatchItems = items;
  saveTerminalWatchlist(items);
}

export function syncSplitViewRuns(host: TerminalSplitViewHost, state: AppState): void {
  host._runs = mergeRunsById(
    state.runs,
    host.activeRunsQuery.belongsToWorkspace ? (host.activeRunsQuery.state.data?.runs ?? []) : [],
  );
}

export function fetchSplitViewSlots(host: TerminalSplitViewHost): void {
  host._availableSlots = applySlotFilters(host, getState().fleet?.slots ?? []).map((s) => s.slot);
}

/** Explicit selection uses the current canonical list, never a prior connection's reply. */
export async function refreshActiveRuns(host: TerminalSplitViewHost): Promise<RunListRow[]> {
  const owner = getResourceWorkspaceKey();
  const connection = gateway.resourceConnectionId;
  await host.activeRunsQuery.retry();
  if (
    !host.isConnected ||
    owner !== getResourceWorkspaceKey() ||
    connection !== gateway.resourceConnectionId
  ) {
    throw new Error('The terminal workspace changed. Select its current runs again.');
  }
  return host.activeRunsQuery.requireReady().runs ?? [];
}

function mergeWorkerInventoryRows(
  host: TerminalSplitViewHost,
  state: ResourceQueryState<TmuxWorkerListResult>,
): void {
  const nodes = state.data?.nodes ?? [];
  const observedWorkers = flattenTmuxWorkers(nodes.filter((node) => node.connected && node.ok));
  host._workerSessions = new Set(
    observedWorkers.map((worker) => encodeWorkerTerminalRef(worker.ref)),
  );
  host._workerNodesWithoutObservation = new Set(
    nodes.filter((node) => node.connected && !node.ok).map((node) => node.nodeId),
  );
  // A superseded reply cannot retire cards. In a ready partial reply, keep
  // the prior rows for connected nodes that could not be observed.
  if (state.status !== 'stale' || !host._workerInventoryVerified) {
    const held = new Map<string, TmuxWorkerSummary[]>();
    for (const worker of host._tmuxWorkers) {
      const nodeId = worker.ref.nodeId;
      if (!host._workerNodesWithoutObservation.has(nodeId)) continue;
      const rows = held.get(nodeId);
      if (rows) rows.push(worker);
      else held.set(nodeId, [worker]);
    }
    host._tmuxWorkers = nodes.flatMap((node) => held.get(node.nodeId) ?? node.workers);
  }
}

export function handleWorkerQueryUpdate(
  host: TerminalSplitViewHost,
  state: ResourceQueryState<TmuxWorkerListResult>,
): void {
  const owner = getResourceWorkspaceKey();
  if (owner !== host._workerOwner || gateway.resourceConnectionId !== host._workerConnection) {
    host._workerOwner = owner;
    host._workerConnection = gateway.resourceConnectionId;
    host._workerInventoryVerified = false;
    host._endingSession = null;
    host._endSessionError = '';
    host._workerListError = '';
  }
  if (
    state.data !== host._workerObservation.data ||
    (state.status === 'ready' && host._workerObservation.status !== 'ready')
  ) {
    mergeWorkerInventoryRows(host, state);
  }
  host._workerObservation = state;
  if (state.status === 'ready' && state.data) {
    host._workerInventoryVerified = host.workerQuery.ready;
    host._workerWatchItems = reconcileTerminalWatchlist(
      host._workerWatchItems,
      state.data.workers,
    ).map((entry) => entry.item);
    saveTerminalWatchlist(host._workerWatchItems);
  }
  if (state.data && state.status !== 'ready' && !host._workerAgeTimer) {
    host._workerAgeTimer = setInterval(() => host.requestUpdate(), 60_000);
  } else if (!state.data || state.status === 'ready') {
    clearInterval(host._workerAgeTimer);
    host._workerAgeTimer = undefined;
  }
}
