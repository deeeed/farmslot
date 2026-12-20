import { useMemo } from 'react';

import {
  flattenTmuxWorkers,
  type NativeSessionInfo,
  reconcileTmuxWorkerWatchlist,
  type RunListRow,
  type SessionGroupMode,
  type TmuxWorkerNodeResult,
  type TmuxWorkerWatchItem,
  type WorkbenchRecord,
} from '@farmslot/protocol';

import type { LabelledReadObservation } from '../../lib/resource-read-status';
import {
  buildCopilotCardModel,
  partitionStandaloneNativeSessions,
  resolveLocalGatewayMachine,
  type WorkerPaneFilter,
} from '../../lib/sessions-screen';
import { buildTmuxWorkerRows, filterTmuxWorkerNodes } from '../../lib/tmux-workers';
import {
  isForeignRun,
  ownRowSearchLimit,
  searchListedRuns,
  searchOwnChats,
} from '../../lib/workbench-own-rows';
import {
  buildSessionListItems,
  filterWorkbenchRows,
  panesEmptyText,
  sessionsHint,
  type SessionsScope,
  type SessionsView,
} from '../../lib/workbench-sessions';
import { useConnectionStore } from '../../store/connection';
import { useFeatureFlagsStore } from '../../store/feature-flags';
import { type GlobalFilters, useFilterStore } from '../../store/filters';
import { useFleetStore } from '../../store/fleet';
import { useHeldConnection } from '../../store/held-connection';
import { useRunStore } from '../../store/runs';
import { useWatchlistStore } from '../../store/watchlist';
import { redactWatchedRun, resolveWatchlistItems } from '../../store/watchlist-model';

import type { WorkersObservations } from './use-workers-observations';
import {
  buildFacetOptions,
  buildWorkerFilterOptions,
  countWorkerPanes,
  filterNodesByWorkerPane,
  watchEntryMatchesFilter,
} from './workers-list-model';

const EMPTY_CHATS: readonly NativeSessionInfo[] = [];
const EMPTY_NODES: TmuxWorkerNodeResult[] = [];
const EMPTY_ROWS: readonly WorkbenchRecord[] = [];
const EMPTY_RUNS: readonly RunListRow[] = [];

function useTmuxWorkerSlice(params: {
  expandedSessions: ReadonlySet<string>;
  filters: GlobalFilters;
  nodes: TmuxWorkerNodeResult[];
  scope: SessionsScope;
  watchItems: readonly TmuxWorkerWatchItem[];
  workerFilter: WorkerPaneFilter;
}) {
  const { expandedSessions, filters, nodes, scope, watchItems, workerFilter } = params;
  const machineFilteredNodes = useMemo(
    () => filterTmuxWorkerNodes(nodes, filters),
    [filters, nodes],
  );
  const machineFilteredWorkers = useMemo(
    () => flattenTmuxWorkers(machineFilteredNodes),
    [machineFilteredNodes],
  );
  const filteredNodes = useMemo(
    () => filterNodesByWorkerPane(machineFilteredNodes, workerFilter),
    [machineFilteredNodes, workerFilter],
  );
  const counts = useMemo(() => countWorkerPanes(machineFilteredWorkers), [machineFilteredWorkers]);
  const watchEntries = useMemo(
    () =>
      scope.paneWatches
        ? reconcileTmuxWorkerWatchlist(watchItems, machineFilteredWorkers).filter((entry) =>
            // Only the pane list shows the Farmslot filter, so only there does it apply.
            watchEntryMatchesFilter(entry, scope.panes ? workerFilter : 'all'),
          )
        : [],
    [machineFilteredWorkers, scope, watchItems, workerFilter],
  );
  const workerRows = useMemo(
    () => (scope.panes ? buildTmuxWorkerRows(filteredNodes, expandedSessions) : []),
    [expandedSessions, filteredNodes, scope],
  );
  const workerFilterOptions = useMemo(() => buildWorkerFilterOptions(counts), [counts]);
  return { counts, filteredNodes, watchEntries, workerFilterOptions, workerRows };
}

function useOrchestratorWatchlist(chats: readonly NativeSessionInfo[]) {
  const items = useWatchlistStore((s) => s.items);
  const showsFarmItems = useMemo(() => items.some((item) => item.kind !== 'native'), [items]);
  const slots = useFleetStore((s) => (showsFarmItems ? s.fleet?.slots : undefined));
  const runs = useRunStore((s) => (showsFarmItems ? s.runs : EMPTY_RUNS));
  const principalId = useConnectionStore((s) => s.principalId);
  const resolved = useMemo(() => {
    const owned = new Map(runs.map((run) => [run.id, !isForeignRun(run, principalId)]));
    return resolveWatchlistItems(items, { runs, slots, nativeSessions: chats }).map((entry) => {
      const own = entry.item.kind !== 'run' || owned.get(entry.item.runId);
      return own ? entry : redactWatchedRun(entry, own === false ? 'foreign' : 'unknown');
    });
  }, [chats, items, principalId, runs, slots]);
  return { items, resolved };
}

interface WorkersListDataParams {
  expandedSessions: ReadonlySet<string>;
  inspecting: boolean;
  observations: WorkersObservations;
  scope: SessionsScope;
  sessionGroup: SessionGroupMode;
  showClosed: boolean;
  view: SessionsView;
  watchItems: readonly TmuxWorkerWatchItem[];
  workerFilter: WorkerPaneFilter;
}

/** The session rows on screen: the workbench's, or the caller's own chats and runs. */
function useSessionRows(
  { observations, scope }: WorkersListDataParams,
  filters: GlobalFilters,
  copilotEnabled: boolean,
) {
  const localMachine = useFleetStore((s) => resolveLocalGatewayMachine(s.fleet?.slots));
  const { copilotVm, list } = observations;
  const chats = observations.chats.data?.sessions ?? EMPTY_CHATS;
  const runs = observations.runs?.data?.runs ?? EMPTY_RUNS;
  const { ownRows: reading, ownSearch } = observations;
  const ownChats = useMemo(() => {
    if (!reading || !ownSearch || !scope.pinned) return EMPTY_ROWS;
    const own = partitionStandaloneNativeSessions(chats, filters, copilotVm.runtime, localMachine);
    return searchOwnChats([...own.active, ...own.closed], ownSearch);
  }, [chats, copilotVm.runtime, filters, localMachine, ownSearch, reading, scope]);
  const principalId = useConnectionStore((s) => s.principalId);
  const ownRuns = useMemo(
    () => (ownSearch ? searchListedRuns(runs, principalId, ownSearch) : EMPTY_ROWS),
    [ownSearch, principalId, runs],
  );
  const ownRows = useMemo(() => [...ownChats, ...ownRuns], [ownChats, ownRuns]);
  const loadedRows = reading ? ownRows : (list.rows ?? EMPTY_ROWS);
  const rows = useMemo(() => {
    const visible = filterWorkbenchRows(loadedRows, filters, localMachine);
    // The pinned card already is the Co-Pilot's row, and without the feature there is none.
    return scope.pinned || !copilotEnabled ? visible.filter((row) => !row.roles.copilot) : visible;
  }, [copilotEnabled, filters, loadedRows, localMachine, scope]);
  return { chats, loadedRows, rows };
}

export function useWorkersListData(params: WorkersListDataParams) {
  const { inspecting, observations, scope, sessionGroup, view } = params;
  const { copilotVm, list, panes } = observations;

  const status = useConnectionStore((s) => s.status);
  const connected = useHeldConnection();
  const filters = useFilterStore((s) => s.filters);
  const copilotEnabled = useFeatureFlagsStore((s) => s.flags.copilot);

  const nodes = panes.data?.nodes ?? EMPTY_NODES;
  const tmux = useTmuxWorkerSlice({ ...params, filters, nodes });
  const { chats, loadedRows, rows } = useSessionRows(params, filters, copilotEnabled);
  const watchlist = useOrchestratorWatchlist(chats);
  const copilotCard = useMemo(
    () => buildCopilotCardModel(copilotVm.runtime, copilotVm.connected, copilotVm.loading),
    [copilotVm.connected, copilotVm.loading, copilotVm.runtime],
  );

  const items = useMemo(
    () =>
      buildSessionListItems({
        copilotCard: scope.pinned && copilotEnabled ? copilotCard : undefined,
        inspecting,
        orchestratorWatchItems: scope.pinned ? watchlist.resolved : [],
        watchEntries: tmux.watchEntries,
        sessions: scope.panes
          ? undefined
          : {
              rows,
              group: sessionGroup,
              hint: sessionsHint({
                facet: view.facet,
                query: view.query,
                loading: list.loading,
                loadedCount: loadedRows.length,
                shownCount: rows.length,
              }),
              waitingCount:
                list.counts?.['needs-you'] ?? rows.filter((row) => row.attention.direct).length,
              hasMore: list.remaining > 0,
            },
        workerRows: tmux.workerRows,
      }),
    [
      copilotCard,
      copilotEnabled,
      inspecting,
      list.counts,
      list.loading,
      list.remaining,
      loadedRows.length,
      rows,
      scope,
      sessionGroup,
      tmux.watchEntries,
      tmux.workerRows,
      view,
      watchlist.resolved,
    ],
  );
  const { chats: chatsRead, ownRows, readsChats, readsPanes, runs } = observations;
  const readObservations = useMemo(
    (): LabelledReadObservation[] => [
      ...(scope.panes || ownRows ? [] : [{ observation: list.observation, label: 'sessions' }]),
      ...(readsPanes ? [{ observation: panes, label: 'workers' }] : []),
      ...(readsChats ? [{ observation: chatsRead, label: 'chats' }] : []),
      ...(runs ? [{ observation: runs, label: 'runs' }] : []),
    ],
    [chatsRead, list.observation, ownRows, panes, readsChats, readsPanes, runs, scope],
  );
  const facetOptions = useMemo(
    () => buildFacetOptions(scope.panes ? { tmux: tmux.counts.all } : (list.counts ?? {})),
    [list.counts, scope, tmux.counts.all],
  );

  return {
    emptyText: panesEmptyText({
      connected,
      workerFilter: params.workerFilter,
      totalNodeCount: nodes.length,
      filteredNodeCount: tmux.filteredNodes.length,
    }),
    facetOptions,
    items,
    orchestratorWatchlistItems: watchlist.items,
    readObservations,
    searchError: list.refusal || (ownRows ? ownRowSearchLimit(observations.ownSearch) : ''),
    status,
    workerFilterOptions: tmux.workerFilterOptions,
  };
}
