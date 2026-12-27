import type { FlashListRef } from '@shopify/flash-list';
import { useIsFocused, useRouter } from 'expo-router';
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import type { GestureResponderEvent } from 'react-native';
import { useShallow } from 'zustand/react/shallow';

import { type RunListRow, slotMachineMap } from '@farmslot/protocol';
import { canActOn } from '@farmslot/protocol/client-cache';

import { useCollapsibleHeaderScroll } from '../../components/use-collapsible-header-scroll';
import { useViewChoice } from '../../components/view-state';
import { triggerSelectionHaptic } from '../../lib/haptics';
import { openNativeRunHistory } from '../../lib/run-collections';
import { useConnectionStore } from '../../store/connection';
import { type GlobalFilters, useFilterStore } from '../../store/filters';
import { useFleetStore } from '../../store/fleet';
import { useHeldConnection } from '../../store/held-connection';
import { type RunFilters, useRunFilterStore } from '../../store/run-filters';
import { useRunStore } from '../../store/runs';
import { useWatchlistStore } from '../../store/watchlist';
import type { WatchlistDestinationHref } from '../../store/watchlist-model';
import { useSharedViewSelection } from '../quick-actions/QuickActionsProvider';

import {
  deriveRunsEmptyState,
  deriveRunsSyncMessage,
  RUNS_TAB_FIELD,
  type RunsListRow,
  type RunsScopeTab,
} from './runs-list-model';
import { useRunsArchive } from './use-runs-archive';
import { useRunsListData } from './use-runs-list-data';

function useRunsStoreBindings() {
  const runs = useRunStore((s) => s.runs);
  const activeLoading = useRunStore((s) => s.activeLoading);
  const hasRunData = useRunStore((s) => Boolean(s.observation.data));
  const historyLoading = useRunStore((s) => s.historyLoading);
  const client = useConnectionStore((s) => s.client);
  const status = useConnectionStore((s) => s.status);
  const authorityEpoch = useConnectionStore((s) => s.authorityEpoch);
  const lastSyncError = useConnectionStore((s) => s.lastSyncError);
  const gatewayUrl = useConnectionStore((s) => s.gatewayUrl);
  const artifactAuthHeaders = useConnectionStore((s) => s.activeProfileHttpAuthHeaders);
  const connected = status === 'connected';
  const heldConnected = useHeldConnection();
  const runsCanAct = useRunStore((s) => canActOn(s.observation, connected));
  const filters = useFilterStore((s) => s.filters);
  const clearFilters = useFilterStore((s) => s.clearAll);
  // Slot status changes many times a minute; the list only needs which machine holds each slot.
  const slotMachines = useFleetStore(useShallow((s) => slotMachineMap(s.fleet?.slots ?? [])));
  const watchlistItems = useWatchlistStore((s) => s.items);
  const watchlistStorageError = useWatchlistStore((s) => s.storageError ?? s.syncError);
  const toggleRunWatch = useWatchlistStore((s) => s.toggleRunWatch);
  const removeWatchItem = useWatchlistStore((s) => s.removeItem);
  const runFilters = useRunFilterStore((s) => s.filters);
  const runFilterCount = useRunFilterStore((s) => s.activeCount)();
  const initRunFilters = useRunFilterStore((s) => s.init);

  return {
    runs,
    activeLoading,
    hasRunData,
    historyLoading,
    client,
    connected,
    heldConnected,
    runsActionable: runsCanAct && Boolean(client),
    authorityEpoch,
    lastSyncError,
    gatewayUrl,
    artifactAuthHeaders,
    filters,
    clearFilters,
    slotMachines,
    watchlistItems,
    watchlistStorageError,
    toggleRunWatch,
    removeWatchItem,
    runFilters,
    runFilterCount,
    initRunFilters,
  };
}

function useRunsScrollControls({
  showScopeBar,
  runRowsLength,
  filters,
  runFilters,
  runsTab,
  searchQuery,
}: {
  searchQuery: string;
  showScopeBar: boolean;
  runRowsLength: number;
  filters: GlobalFilters;
  runFilters: RunFilters;
  runsTab: RunsScopeTab;
}) {
  const listRef = useRef<FlashListRef<RunsListRow>>(null);
  const [measuredSubBarHeight, setMeasuredSubBarHeight] = useState(88);
  const collapsibleScroll = useCollapsibleHeaderScroll({
    subBarHeight: showScopeBar && runRowsLength > 0 ? measuredSubBarHeight : 0,
    searchQuery,
  });
  const resetScroll = collapsibleScroll.reset;

  useEffect(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
    resetScroll();
  }, [filters, resetScroll, runFilters, runsTab]);

  useEffect(() => {
    if (runRowsLength === 0) resetScroll();
  }, [resetScroll, runRowsLength]);

  const scrollToTop = useCallback(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: true });
  }, []);

  const scrollToBottom = useCallback(() => {
    listRef.current?.scrollToEnd({ animated: true });
  }, []);

  return {
    listRef,
    measuredSubBarHeight,
    setMeasuredSubBarHeight,
    collapsibleScroll,
    scrollToTop,
    scrollToBottom,
  };
}

function useRunsScopeHandlers({
  connected,
  activeLoading,
  initRunFilters,
}: {
  connected: boolean;
  activeLoading: boolean;
  initRunFilters: () => Promise<void>;
}) {
  const router = useRouter();
  // The box shows the link's `q`, which the filter sheet edits too.
  const searchQuery = useRunFilterStore((s) => s.filters.search);
  const setSearchQuery = useRunFilterStore((s) => s.setSearch);
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [runsTab, setRunsTab] = useViewChoice(RUNS_TAB_FIELD);
  const showAllRuns = runsTab !== 'active';

  useSharedViewSelection({
    pathname: '/runs',
    params: {},
    runsTab,
  });

  useEffect(() => {
    void initRunFilters();
  }, [initRunFilters]);

  const openHistory = useCallback(() => {
    setRunsTab('all');
    void openNativeRunHistory();
  }, [setRunsTab]);

  useEffect(() => {
    if (!connected || !showAllRuns || runsTab === 'failed' || activeLoading) return;
    void openNativeRunHistory();
  }, [activeLoading, connected, runsTab, showAllRuns]);

  const handleChangeScope = useCallback(
    (next: RunsScopeTab) => {
      if (next === 'all') {
        openHistory();
        return;
      }
      setRunsTab(next);
    },
    [openHistory, setRunsTab],
  );

  const handleOpenFilters = useCallback(() => router.push('/run-filters'), [router]);
  const handleOpenEvals = useCallback(() => router.push('/evals'), [router]);
  const handleClearSearch = useCallback(() => setSearchQuery(''), [setSearchQuery]);

  return {
    runsTab,
    showAllRuns,
    searchQuery,
    deferredSearchQuery,
    setSearchQuery,
    openHistory,
    handleChangeScope,
    handleOpenFilters,
    handleOpenEvals,
    handleClearSearch,
  };
}

export function useRunsScreenController() {
  const router = useRouter();
  const focused = useIsFocused();
  const store = useRunsStoreBindings();
  const scope = useRunsScopeHandlers({
    connected: store.connected,
    activeLoading: store.activeLoading,
    initRunFilters: store.initRunFilters,
  });
  const hasFilters = store.filters.projects.length > 0 || store.filters.machines.length > 0;

  const handleOpenWatchlistItem = useCallback(
    (href: WatchlistDestinationHref) => router.push(href),
    [router],
  );
  const handleToggleRunCardWatch = useCallback(
    (run: RunListRow, event: GestureResponderEvent) => {
      event.stopPropagation();
      triggerSelectionHaptic();
      store.toggleRunWatch({
        runId: run.id,
        slotId: run.slotId,
        title: run.ticketOrPr?.trim() || run.summary?.trim() || run.id,
        project: run.project,
      });
    },
    [store.toggleRunWatch],
  );

  const listData = useRunsListData({
    focused,
    authorityEpoch: store.authorityEpoch,
    runs: store.runs,
    filters: store.filters,
    hasFilters,
    runFilters: store.runFilters,
    runFilterCount: store.runFilterCount,
    slotMachines: store.slotMachines,
    scope: scope.runsTab,
    deferredSearchQuery: scope.deferredSearchQuery,
  });
  const archive = useRunsArchive(store.client);
  const showScopeBar = store.heldConnected || store.hasRunData;
  const scrollControls = useRunsScrollControls({
    showScopeBar,
    runRowsLength: listData.runRows.length,
    filters: store.filters,
    runFilters: store.runFilters,
    runsTab: scope.runsTab,
    searchQuery: scope.searchQuery,
  });

  const watchlistExtraKey = useMemo(
    () => store.watchlistItems.map((item) => item.id).join(','),
    [store.watchlistItems],
  );
  const runsSyncMessage = deriveRunsSyncMessage(store.historyLoading, store.activeLoading);
  const emptyState = deriveRunsEmptyState({
    connected: store.heldConnected,
    runsSyncMessage,
    hasSearchQuery: listData.hasSearchQuery,
    hasFilters,
    showAllRuns: scope.showAllRuns,
    failedOnly: scope.runsTab === 'failed',
    filteredRunsCount: listData.filteredRunsCount,
    lastSyncError: store.lastSyncError,
  });

  return {
    focused,
    showScopeBar,
    showWatchlistRail: store.watchlistItems.length > 0 || Boolean(store.watchlistStorageError),
    clearFilters: store.clearFilters,
    runFilterCount: store.runFilterCount,
    gatewayUrl: store.gatewayUrl,
    artifactAuthHeaders: store.artifactAuthHeaders,
    runsActionable: store.runsActionable,
    watchlistItems: store.watchlistItems,
    watchlistStorageError: store.watchlistStorageError,
    removeWatchItem: store.removeWatchItem,
    handleOpenWatchlistItem,
    handleToggleRunCardWatch,
    listExtraData: `${archive.archivingRunId ?? ''}|${watchlistExtraKey}`,
    emptyState,
    ...scope,
    ...scrollControls,
    ...listData,
    ...archive,
  };
}
