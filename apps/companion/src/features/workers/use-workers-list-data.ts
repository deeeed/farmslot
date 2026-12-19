import { useMemo } from 'react';

import {
  flattenTmuxWorkers,
  type NativeSessionInfo,
  type NativeSessionListResult,
  reconcileTmuxWorkerWatchlist,
  type RunListRow,
  searchSessions,
  type SessionGroupMode,
  type SessionSearchAnswer,
  type TmuxWorkerListResult,
  type TmuxWorkerNodeResult,
  type TmuxWorkerWatchItem,
} from '@farmslot/protocol';
import type { ResourceQuery, ResourceQueryState } from '@farmslot/protocol/client-cache';

import {
  buildCopilotCardModel,
  buildSessionListItems,
  buildSessionReadObservations,
  partitionStandaloneNativeSessions,
  resolveLocalGatewayMachine,
  type SessionListItem,
  sessionsEmptyText,
  sessionTransportCounts,
  type SessionTransportFilter,
  type WorkerPaneFilter,
} from '../../lib/sessions-screen';
import { buildTmuxWorkerRows, filterTmuxWorkerNodes } from '../../lib/tmux-workers';
import { useConnectionStore } from '../../store/connection';
import { useFeatureFlagsStore } from '../../store/feature-flags';
import { type GlobalFilters, useFilterStore } from '../../store/filters';
import { useFleetStore } from '../../store/fleet';
import { useHeldConnection } from '../../store/held-connection';
import { useRunStore } from '../../store/runs';
import { useWatchlistStore } from '../../store/watchlist';
import { resolveWatchlistItems } from '../../store/watchlist-model';
import type { useCopilotController } from '../copilot/use-copilot-controller';

import {
  buildTransportFilterOptions,
  buildWorkerFilterOptions,
  countWorkerPanes,
  filterNodesByWorkerPane,
  watchEntryMatchesFilter,
} from './workers-list-model';

const EMPTY_NATIVE_SESSIONS: readonly NativeSessionInfo[] = [];
const EMPTY_NODES: TmuxWorkerNodeResult[] = [];
const EMPTY_RUNS: readonly RunListRow[] = [];

type CopilotViewModel = ReturnType<typeof useCopilotController>['viewModel'];

function useTmuxWorkerSlice(params: {
  expandedSessions: ReadonlySet<string>;
  filters: GlobalFilters;
  nodes: TmuxWorkerNodeResult[];
  watchItems: readonly TmuxWorkerWatchItem[];
  workerFilter: WorkerPaneFilter;
}) {
  const { expandedSessions, filters, nodes, watchItems, workerFilter } = params;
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
  const workerFilterCounts = useMemo(
    () => countWorkerPanes(machineFilteredWorkers),
    [machineFilteredWorkers],
  );
  const watchEntries = useMemo(
    () =>
      reconcileTmuxWorkerWatchlist(watchItems, machineFilteredWorkers).filter((entry) =>
        watchEntryMatchesFilter(entry, workerFilter),
      ),
    [machineFilteredWorkers, watchItems, workerFilter],
  );
  const workerRows = useMemo(
    () => buildTmuxWorkerRows(filteredNodes, expandedSessions),
    [expandedSessions, filteredNodes],
  );
  const workerFilterOptions = useMemo(
    () => buildWorkerFilterOptions(workerFilterCounts),
    [workerFilterCounts],
  );

  return { filteredNodes, watchEntries, workerFilterCounts, workerFilterOptions, workerRows };
}

function useNativeSessionSlice(params: {
  copilotVm: CopilotViewModel;
  filters: GlobalFilters;
  localGatewayMachine: string | undefined;
  rawNativeSessions: readonly NativeSessionInfo[];
  showClosedNative: boolean;
  sessionQuery: string;
  searchAnswer: SessionSearchAnswer | null;
}) {
  const { copilotVm, filters, localGatewayMachine, rawNativeSessions, showClosedNative } = params;
  const { searchAnswer, sessionQuery } = params;
  const copilotCard = useMemo(
    () => buildCopilotCardModel(copilotVm.runtime, copilotVm.connected, copilotVm.loading),
    [copilotVm.connected, copilotVm.loading, copilotVm.runtime],
  );
  const { active: activeNativeSessions, closed: closedNativeSessions } = useMemo(
    () =>
      partitionStandaloneNativeSessions(
        rawNativeSessions,
        filters,
        copilotVm.runtime,
        localGatewayMachine,
      ),
    [copilotVm.runtime, filters, localGatewayMachine, rawNativeSessions],
  );
  const nativeSearch = useMemo(
    () =>
      searchSessions({
        active: activeNativeSessions,
        closed: closedNativeSessions,
        showClosed: showClosedNative,
        query: sessionQuery,
        answer: searchAnswer,
      }),
    [activeNativeSessions, closedNativeSessions, searchAnswer, sessionQuery, showClosedNative],
  );
  return {
    closedNativeCount: closedNativeSessions.length,
    copilotCard,
    nativeSearch,
  };
}

interface WorkersListDataParams {
  copilotVm: CopilotViewModel;
  expandedSessions: ReadonlySet<string>;
  nativeObservation: ResourceQueryState<NativeSessionListResult>;
  nativeQuery: ResourceQuery<NativeSessionListResult> | undefined;
  observation: ResourceQueryState<TmuxWorkerListResult>;
  showClosedNative: boolean;
  sessionGroup: SessionGroupMode;
  sessionQuery: string;
  searchAnswer: SessionSearchAnswer | null;
  transportFilter: SessionTransportFilter;
  watchItems: readonly TmuxWorkerWatchItem[];
  workerFilter: WorkerPaneFilter;
}

function useOrchestratorWatchlistSlice(rawNativeSessions: readonly NativeSessionInfo[]) {
  const orchestratorWatchlistItems = useWatchlistStore((s) => s.items);
  const showsFarmItems = useMemo(
    () => orchestratorWatchlistItems.some((item) => item.kind !== 'native'),
    [orchestratorWatchlistItems],
  );
  const fleetSlots = useFleetStore((s) => (showsFarmItems ? s.fleet?.slots : undefined));
  const runs = useRunStore((s) => (showsFarmItems ? s.runs : EMPTY_RUNS));
  const resolvedOrchestratorWatchItems = useMemo(
    () =>
      resolveWatchlistItems(orchestratorWatchlistItems, {
        runs,
        slots: fleetSlots,
        nativeSessions: rawNativeSessions,
      }),
    [fleetSlots, orchestratorWatchlistItems, rawNativeSessions, runs],
  );
  return { orchestratorWatchlistItems, resolvedOrchestratorWatchItems };
}

export function useWorkersListData(params: WorkersListDataParams) {
  const {
    copilotVm,
    expandedSessions,
    nativeObservation,
    nativeQuery,
    observation,
    showClosedNative,
    sessionGroup,
    sessionQuery,
    searchAnswer,
    transportFilter,
    watchItems,
    workerFilter,
  } = params;

  const status = useConnectionStore((s) => s.status);
  const heldConnected = useHeldConnection();
  const filters = useFilterStore((s) => s.filters);
  const localGatewayMachine = useFleetStore((s) => resolveLocalGatewayMachine(s.fleet?.slots));
  const copilotEnabled = useFeatureFlagsStore((s) => s.flags.copilot);

  const nodes = observation.data?.nodes ?? EMPTY_NODES;
  const rawNativeSessions = nativeObservation.data?.sessions ?? EMPTY_NATIVE_SESSIONS;

  const tmuxSlice = useTmuxWorkerSlice({
    expandedSessions,
    filters,
    nodes,
    watchItems,
    workerFilter,
  });
  const nativeSlice = useNativeSessionSlice({
    copilotVm,
    filters,
    localGatewayMachine,
    rawNativeSessions,
    showClosedNative,
    sessionQuery,
    searchAnswer,
  });
  const { orchestratorWatchlistItems, resolvedOrchestratorWatchItems } =
    useOrchestratorWatchlistSlice(rawNativeSessions);

  const transportCounts = useMemo(
    () =>
      sessionTransportCounts({
        copilotActive: nativeSlice.copilotCard.active,
        nativeCount: nativeSlice.nativeSearch.sessions.length,
        tmuxCount: tmuxSlice.workerFilterCounts.all,
      }),
    [
      nativeSlice.copilotCard.active,
      nativeSlice.nativeSearch.sessions.length,
      tmuxSlice.workerFilterCounts.all,
    ],
  );
  const items = useMemo((): SessionListItem[] => {
    const built = buildSessionListItems({
      transportFilter,
      copilotCard: nativeSlice.copilotCard,
      nativeSessions: nativeSlice.nativeSearch.sessions,
      nativeSearch: nativeSlice.nativeSearch,
      sessionGroup,
      closedNativeCount: nativeSlice.closedNativeCount,
      orchestratorWatchItems: resolvedOrchestratorWatchItems,
      watchEntries: tmuxSlice.watchEntries,
      workerRows: tmuxSlice.workerRows,
    });
    return copilotEnabled ? built : built.filter((item) => item.type !== 'copilot-pinned');
  }, [
    copilotEnabled,
    nativeSlice.closedNativeCount,
    nativeSlice.copilotCard,
    nativeSlice.nativeSearch,
    resolvedOrchestratorWatchItems,
    sessionGroup,
    tmuxSlice.watchEntries,
    tmuxSlice.workerRows,
    transportFilter,
  ]);
  const emptyText = sessionsEmptyText({
    connected: heldConnected,
    transportFilter,
    workerFilter,
    totalNodeCount: nodes.length,
    filteredNodeCount: tmuxSlice.filteredNodes.length,
  });
  const readObservations = useMemo(
    () =>
      buildSessionReadObservations({
        transportFilter,
        workersObservation: observation,
        nativeObservation,
        hasNativeQuery: Boolean(nativeQuery),
      }),
    [nativeObservation, nativeQuery, observation, transportFilter],
  );
  const transportOptions = useMemo(
    () => buildTransportFilterOptions(transportFilter, transportCounts),
    [transportCounts, transportFilter],
  );

  return {
    closedNativeCount: nativeSlice.closedNativeCount,
    copilotCard: nativeSlice.copilotCard,
    emptyText,
    items,
    orchestratorWatchlistItems,
    readObservations,
    status,
    transportOptions,
    workerFilterOptions: tmuxSlice.workerFilterOptions,
  };
}
