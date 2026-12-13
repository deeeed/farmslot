import type { FlashListRef } from '@shopify/flash-list';
import { useIsFocused, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GestureResponderEvent } from 'react-native';

import type { NativeSessionInfo, TmuxWorkerRef, TmuxWorkerSummary } from '@farmslot/protocol';

import { useCollapsibleHeaderScroll } from '../../components/CollapsibleHeader';
import { triggerSelectionHaptic } from '../../lib/haptics';
import { heldDataUsable } from '../../lib/resource-read-status';
import {
  nativeSessionRouteParams,
  nativeSessionTitle,
  type SessionListItem,
  type SessionTransportFilter,
  type WorkerPaneFilter,
} from '../../lib/sessions-screen';
import { tmuxWorkerRouteParams, tmuxWorkerRouteParamsFromRef } from '../../lib/tmux-workers';
import { useWatchlistStore } from '../../store/watchlist';
import type { WatchlistDestinationHref } from '../../store/watchlist-model';

import { useTerminalWatchlist } from './use-terminal-watchlist';
import { useWorkersListData } from './use-workers-list-data';
import { useWorkersObservations } from './use-workers-observations';

function useWorkersNavigation(copilotPathname: '/(tabs)/copilot') {
  const router = useRouter();

  const openCopilot = useCallback(() => {
    router.push(copilotPathname);
  }, [copilotPathname, router]);

  const openNativeSessions = useCallback(() => {
    router.push('/native');
  }, [router]);

  const openNativeSession = useCallback(
    (session: NativeSessionInfo) => {
      router.push({ pathname: '/native', params: nativeSessionRouteParams(session) });
    },
    [router],
  );

  const openWorkerRef = useCallback(
    (ref: TmuxWorkerRef, title?: string) => {
      router.push({
        pathname: '/terminal/worker',
        params: tmuxWorkerRouteParamsFromRef(ref, title),
      });
    },
    [router],
  );

  const openWorker = useCallback(
    (worker: TmuxWorkerSummary) => {
      router.push({ pathname: '/terminal/worker', params: tmuxWorkerRouteParams(worker) });
    },
    [router],
  );

  const openWatchlistHref = useCallback(
    (href: WatchlistDestinationHref) => {
      router.push(href);
    },
    [router],
  );

  return {
    openCopilot,
    openNativeSession,
    openNativeSessions,
    openWatchlistHref,
    openWorker,
    openWorkerRef,
  };
}

function useWorkersScrollControls(
  transportFilter: SessionTransportFilter,
  workerFilter: WorkerPaneFilter,
) {
  const listRef = useRef<FlashListRef<SessionListItem>>(null);
  const [measuredSubBarHeight, setMeasuredSubBarHeight] = useState(72);
  const collapsibleScroll = useCollapsibleHeaderScroll({
    subBarHeight: measuredSubBarHeight,
  });

  useEffect(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
    collapsibleScroll.reset();
  }, [collapsibleScroll.reset, transportFilter, workerFilter]);

  const scrollToTop = useCallback(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: true });
  }, []);

  const scrollToBottom = useCallback(() => {
    listRef.current?.scrollToEnd({ animated: true });
  }, []);

  return {
    collapsibleScroll,
    listRef,
    measuredSubBarHeight,
    scrollToBottom,
    scrollToTop,
    setMeasuredSubBarHeight,
  };
}

export function useWorkersScreenController() {
  const focused = useIsFocused();
  const toggleNativeWatch = useWatchlistStore((s) => s.toggleNativeWatch);
  const removeOrchestratorWatchItem = useWatchlistStore((s) => s.removeItem);
  const [transportFilter, setTransportFilter] = useState<SessionTransportFilter>('all');
  const [workerFilter, setWorkerFilter] = useState<WorkerPaneFilter>('adhoc');
  const [showClosedNative, setShowClosedNative] = useState(false);
  const [expandedSessions, setExpandedSessions] = useState<Set<string>>(() => new Set());

  const observations = useWorkersObservations({ focused, transportFilter });
  const watchlist = useTerminalWatchlist(observations.observation);
  const listData = useWorkersListData({
    copilotVm: observations.copilotVm,
    expandedSessions,
    nativeObservation: observations.nativeObservation,
    nativeQuery: observations.nativeQuery,
    observation: observations.observation,
    showClosedNative,
    transportFilter,
    watchItems: watchlist.watchItems,
    workerFilter,
  });
  const navigation = useWorkersNavigation(listData.copilotCard.pathname);
  const scroll = useWorkersScrollControls(transportFilter, workerFilter);

  const toggleSession = useCallback((sessionKey: string) => {
    setExpandedSessions((prev) => {
      const next = new Set(prev);
      if (next.has(sessionKey)) next.delete(sessionKey);
      else next.add(sessionKey);
      return next;
    });
  }, []);

  const toggleShowClosedNative = useCallback(() => {
    setShowClosedNative((prev) => !prev);
  }, []);

  const toggleWatchedNativeSession = useCallback(
    (session: NativeSessionInfo, event?: GestureResponderEvent) => {
      event?.stopPropagation();
      triggerSelectionHaptic();
      toggleNativeWatch({
        sessionId: session.id,
        executionNodeId: session.executionNodeId,
        title: session.name?.trim() || nativeSessionTitle(session),
      });
    },
    [toggleNativeWatch],
  );

  const removeWatchedOrchestratorItem = useCallback(
    (id: string, event?: GestureResponderEvent) => {
      event?.stopPropagation();
      triggerSelectionHaptic();
      removeOrchestratorWatchItem(id);
    },
    [removeOrchestratorWatchItem],
  );

  const handleRefresh = useCallback(() => {
    void observations.refresh();
  }, [observations.refresh]);

  const listExtraData = useMemo(
    () => ({
      closedNativeCount: listData.closedNativeCount,
      orchestratorWatchlistItems: listData.orchestratorWatchlistItems,
      showClosedNative,
      watchItems: watchlist.watchItems,
    }),
    [
      listData.closedNativeCount,
      listData.orchestratorWatchlistItems,
      showClosedNative,
      watchlist.watchItems,
    ],
  );

  return {
    ...listData,
    ...navigation,
    ...scroll,
    error: watchlist.error,
    handleRefresh,
    listExtraData,
    // Rows on screen stay usable while a reread is in flight or is quietly retried.
    needsRetry:
      observations.observation.status !== 'ready' &&
      !heldDataUsable(observations.observation, true),
    refreshing: observations.refreshing,
    removeWatchedEntry: watchlist.removeWatchedEntry,
    removeWatchedOrchestratorItem,
    setTransportFilter,
    setWorkerFilter,
    showClosedNative,
    toggleSession,
    toggleShowClosedNative,
    toggleWatchedNativeSession,
    toggleWatchedWorker: watchlist.toggleWatchedWorker,
    transportFilter,
    watchItems: watchlist.watchItems,
    workerFilter,
  };
}
