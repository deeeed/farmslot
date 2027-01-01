import type { FlashListRef } from '@shopify/flash-list';
import { useIsFocused, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GestureResponderEvent } from 'react-native';

import {
  chooseWorkbenchFacet,
  chooseWorkbenchKind,
  SESSION_GROUP_FIELD,
  SESSION_SEARCH_FIELD,
  type TmuxWorkerRef,
  type TmuxWorkerSummary,
  WORKBENCH_FACET_FIELD,
  WORKBENCH_KIND_FIELD,
  type WorkbenchFacet,
  type WorkbenchKindFilter,
  type WorkbenchRecord,
} from '@farmslot/protocol';

import { useCollapsibleHeaderScroll } from '../../components/use-collapsible-header-scroll';
import { useViewChoice, useViewToggle, useViewUpdate } from '../../components/view-state';
import { triggerSelectionHaptic } from '../../lib/haptics';
import { heldDataUsable } from '../../lib/resource-read-status';
import { sessionOpenTarget } from '../../lib/session-open-target';
import type { WorkerPaneFilter } from '../../lib/sessions-screen';
import { tmuxWorkerRouteParams, tmuxWorkerRouteParamsFromRef } from '../../lib/tmux-workers';
import {
  type SessionListItem,
  sessionsScope,
  type SessionsView,
} from '../../lib/workbench-sessions';
import { useWatchlistStore } from '../../store/watchlist';
import type { WatchlistDestinationHref } from '../../store/watchlist-model';

import { useTerminalWatchlist } from './use-terminal-watchlist';
import { useWorkbenchInspector } from './use-workbench-inspector';
import { useWorkersListData } from './use-workers-list-data';
import { useWorkersObservations } from './use-workers-observations';
import {
  DEFAULT_HIDE_IDLE_SHELLS,
  readCollapsedSessionFolds,
  SESSIONS_FOLDS_FIELD,
  toggleCollapsedFold,
  toggleKeyInSet,
} from './workers-list-model';

const SEARCH_DEBOUNCE_MS = 250;

function useWorkersNavigation(showPanes: (paneSessionKey: string) => void) {
  const router = useRouter();

  const openCopilot = useCallback(() => {
    router.push('/(tabs)/copilot');
  }, [router]);

  const openNativeSessions = useCallback(() => {
    router.push('/native');
  }, [router]);

  const openRecord = useCallback(
    (record: WorkbenchRecord) => {
      const target = sessionOpenTarget(record);
      if (!target) return;
      if ('href' in target) router.push(target.href);
      else showPanes(target.paneSessionKey);
    },
    [router, showPanes],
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
    openNativeSessions,
    openRecord,
    openWatchlistHref,
    openWorker,
    openWorkerRef,
  };
}

/** `position` names what the list is showing; a change starts it from the top. */
function useWorkersScrollControls(position: string, searchQuery: string) {
  const listRef = useRef<FlashListRef<SessionListItem>>(null);
  const [measuredSubBarHeight, setMeasuredSubBarHeight] = useState(72);
  const collapsibleScroll = useCollapsibleHeaderScroll({
    subBarHeight: measuredSubBarHeight,
    searchQuery,
  });

  useEffect(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
    collapsibleScroll.reset();
  }, [collapsibleScroll.reset, position]);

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

/** The view the URL names; its search text settles once typing pauses. */
function useSessionsView() {
  const [facet] = useViewChoice(WORKBENCH_FACET_FIELD);
  const [kind] = useViewChoice(WORKBENCH_KIND_FIELD);
  const [sessionQuery, setSessionQuery] = useViewChoice(SESSION_SEARCH_FIELD, 'replace');
  const [query, setQuery] = useState(sessionQuery);
  useEffect(() => {
    const timer = setTimeout(() => setQuery(sessionQuery), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [sessionQuery]);
  const view = useMemo((): SessionsView => ({ facet, kind, query }), [facet, kind, query]);
  const scope = useMemo(() => sessionsScope(view), [view]);
  const update = useViewUpdate();
  const choose = useCallback(
    (next: { facet: WorkbenchFacet; kind: WorkbenchKindFilter }, search?: string) =>
      update((values) => {
        values.set(WORKBENCH_FACET_FIELD, next.facet);
        values.set(WORKBENCH_KIND_FIELD, next.kind);
        if (search !== undefined) values.set(SESSION_SEARCH_FIELD, search);
      }),
    [update],
  );
  const chooseFacet = useCallback(
    (next: WorkbenchFacet) => choose(chooseWorkbenchFacet(next, kind)),
    [choose, kind],
  );
  const chooseKind = useCallback(
    (next: WorkbenchKindFilter) => choose(chooseWorkbenchKind(facet, next)),
    [choose, facet],
  );
  return { choose, chooseFacet, chooseKind, scope, sessionQuery, setSessionQuery, view };
}

function useExpandedSessions() {
  const [expandedSessions, setExpandedSessions] = useState<Set<string>>(() => new Set());
  const expandSession = useCallback((sessionKey: string) => {
    setExpandedSessions((prev) => new Set(prev).add(sessionKey));
  }, []);
  const toggleSession = useCallback((sessionKey: string) => {
    setExpandedSessions((prev) => toggleKeyInSet(prev, sessionKey));
  }, []);
  return { expandedSessions, expandSession, toggleSession };
}

function useCollapsibleSessions() {
  const [folds, setFolds] = useViewChoice(SESSIONS_FOLDS_FIELD);
  const { collapsedGroups, collapsedParents } = useMemo(
    () => readCollapsedSessionFolds(folds),
    [folds],
  );
  const toggleGroup = useCallback(
    (groupKey: string) => {
      triggerSelectionHaptic();
      setFolds((prev) => toggleCollapsedFold(prev, 'group', groupKey));
    },
    [setFolds],
  );
  const toggleParent = useCallback(
    (parentKey: string) => {
      triggerSelectionHaptic();
      setFolds((prev) => toggleCollapsedFold(prev, 'parent', parentKey));
    },
    [setFolds],
  );
  return { collapsedGroups, collapsedParents, toggleGroup, toggleParent };
}

function useWorkersSheetControls(
  choose: (next: { facet: WorkbenchFacet; kind: WorkbenchKindFilter }, search?: string) => void,
  setWorkerFilter: (value: WorkerPaneFilter) => void,
  showsPanes: boolean,
) {
  const [hideIdleShells, setHideIdleShells] = useViewToggle(
    'sessions-hide-idle-shells',
    DEFAULT_HIDE_IDLE_SHELLS,
  );
  const [revealedIdleSessionKey, setRevealedIdleSessionKey] = useState<string | null>(null);
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);
  useEffect(() => {
    if (!showsPanes) setRevealedIdleSessionKey(null);
  }, [showsPanes]);
  const toggleHideIdleShells = useCallback(() => {
    triggerSelectionHaptic();
    setRevealedIdleSessionKey(null);
    setHideIdleShells((prev) => !prev);
  }, [setHideIdleShells]);
  const openFilterSheet = useCallback(() => {
    triggerSelectionHaptic();
    setFilterSheetOpen(true);
  }, []);
  const closeFilterSheet = useCallback(() => {
    setFilterSheetOpen(false);
  }, []);
  const resetFilters = useCallback(() => {
    triggerSelectionHaptic();
    setRevealedIdleSessionKey(null);
    setWorkerFilter('adhoc');
    setHideIdleShells(DEFAULT_HIDE_IDLE_SHELLS);
    choose({ facet: 'all', kind: 'all' }, '');
  }, [choose, setHideIdleShells, setWorkerFilter]);
  return {
    controls: {
      closeFilterSheet,
      filterSheetOpen,
      hideIdleShells,
      openFilterSheet,
      resetFilters,
      toggleHideIdleShells,
    },
    revealedIdleSessionKey,
    revealIdleSession: setRevealedIdleSessionKey,
  };
}

function useWorkersListExtraData(params: {
  collapsedGroups: ReadonlySet<string>;
  collapsedParents: ReadonlySet<string>;
  hideIdleShells: boolean;
  inspector: ReturnType<typeof useWorkbenchInspector>;
  loadingMore: boolean;
  moreError?: string;
  orchestratorWatchlistItems: ReturnType<typeof useWorkersListData>['orchestratorWatchlistItems'];
  ownRows: boolean;
  remaining: number;
  sessionGroup: string;
  showClosed: boolean;
  watchItems: ReturnType<typeof useTerminalWatchlist>['watchItems'];
}) {
  const {
    collapsedGroups,
    collapsedParents,
    hideIdleShells,
    inspector,
    loadingMore,
    moreError,
    orchestratorWatchlistItems,
    ownRows,
    remaining,
    sessionGroup,
    showClosed,
    watchItems,
  } = params;
  return useMemo(
    () => ({
      collapsedGroups,
      collapsedParents,
      hideIdleShells,
      inspector,
      ownRows,
      list: [loadingMore, moreError, remaining],
      orchestratorWatchlistItems,
      sessionGroup,
      showClosed,
      watchItems,
    }),
    [
      collapsedGroups,
      collapsedParents,
      hideIdleShells,
      inspector,
      loadingMore,
      moreError,
      orchestratorWatchlistItems,
      ownRows,
      remaining,
      sessionGroup,
      showClosed,
      watchItems,
    ],
  );
}

/** Pins of chats and runs, kept on this device. */
function useWatchActions() {
  const toggleNativeWatch = useWatchlistStore((s) => s.toggleNativeWatch);
  const removeOrchestratorWatchItem = useWatchlistStore((s) => s.removeItem);

  const toggleWatchedChat = useCallback(
    ({ ref, title }: WorkbenchRecord, event?: GestureResponderEvent) => {
      event?.stopPropagation();
      if (ref.entity !== 'native') return;
      triggerSelectionHaptic();
      const { executionNodeId, sessionId } = ref;
      toggleNativeWatch({ sessionId, executionNodeId, title });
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

  return { removeWatchedOrchestratorItem, toggleWatchedChat };
}

export function useWorkersScreenController() {
  const focused = useIsFocused();
  const watchesChats = useWatchlistStore((s) => s.items.some((item) => item.kind === 'native'));
  const { choose, chooseFacet, chooseKind, scope, sessionQuery, setSessionQuery, view } =
    useSessionsView();
  const [sessionGroup, setSessionGroup] = useViewChoice(SESSION_GROUP_FIELD);
  const [workerFilter, setWorkerFilter] = useState<WorkerPaneFilter>('adhoc');
  const sheet = useWorkersSheetControls(choose, setWorkerFilter, scope.panes);
  // Command Center's split view keeps the same choice under the same name.
  const [showClosed, setShowClosed] = useViewToggle('sessions-show-closed');
  const { expandedSessions, expandSession, toggleSession } = useExpandedSessions();
  const { collapsedGroups, collapsedParents, toggleGroup, toggleParent } = useCollapsibleSessions();

  const watchlist = useTerminalWatchlist();
  const { refreshWatchItems, watchItems } = watchlist;
  const observations = useWorkersObservations({
    focused,
    scope,
    showClosed,
    view,
    watchesChats,
    watchesPanes: watchItems.length > 0,
  });
  const inspector = useWorkbenchInspector(focused, observations.access);
  const watchActions = useWatchActions();
  const { list, panes, primary } = observations;
  useEffect(() => refreshWatchItems(panes), [panes, refreshWatchItems]);
  const listData = useWorkersListData({
    collapsedGroups,
    collapsedParents,
    expandedSessions,
    hideIdleShells: sheet.controls.hideIdleShells,
    inspecting: Boolean(inspector.selected),
    observations,
    revealedIdleSessionKey: sheet.revealedIdleSessionKey,
    scope,
    sessionGroup,
    showClosed,
    view,
    watchItems,
    workerFilter,
  });

  /** A tmux session opens as its panes; scoped exemption keeps it visible until reset/nav away. */
  const showPanes = useCallback(
    (paneSessionKey: string) => {
      expandSession(paneSessionKey);
      sheet.revealIdleSession(paneSessionKey);
      setWorkerFilter('all');
      choose({ facet: 'tmux', kind: 'all' }, '');
    },
    [choose, expandSession, sheet.revealIdleSession],
  );
  const navigation = useWorkersNavigation(showPanes);
  const scroll = useWorkersScrollControls(
    [view.facet, view.kind, workerFilter, inspector.selected].join(' '),
    sessionQuery,
  );

  const toggleShowClosed = useCallback(() => {
    setShowClosed((prev) => !prev);
  }, [setShowClosed]);

  const listExtraData = useWorkersListExtraData({
    collapsedGroups,
    collapsedParents,
    hideIdleShells: sheet.controls.hideIdleShells,
    inspector,
    loadingMore: list.loadingMore,
    moreError: list.moreError,
    orchestratorWatchlistItems: listData.orchestratorWatchlistItems,
    ownRows: observations.ownRows,
    remaining: list.remaining,
    sessionGroup,
    showClosed,
    watchItems,
  });

  return {
    ...listData,
    ...navigation,
    ...scroll,
    ...sheet.controls,
    ...watchActions,
    error: watchlist.error,
    facet: view.facet,
    handleRefresh: observations.refresh,
    /** `workbench.get` is refused with the rest, so a reader's own rows offer no details. */
    inspectRow: observations.ownRows ? undefined : inspector.inspect,
    inspector,
    kind: view.kind,
    listExtraData,
    loadMore: list.loadMore,
    loadingMore: list.loadingMore,
    moreError: list.moreError,
    // Rows on screen stay usable while a reread is in flight or is quietly retried.
    needsRetry: !list.refusal && primary.status !== 'ready' && !heldDataUsable(primary, true),
    refreshing: primary.status === 'loading',
    remaining: list.remaining,
    removeWatchedEntry: watchlist.removeWatchedEntry,
    sessionGroup,
    sessionQuery,
    setFacet: chooseFacet,
    setKind: chooseKind,
    setSessionGroup,
    setSessionQuery,
    setWorkerFilter,
    showClosed: scope.closable ? showClosed : undefined,
    showsPanes: scope.panes,
    toggleGroup,
    toggleParent,
    toggleSession,
    toggleShowClosed,
    toggleWatchedWorker: watchlist.toggleWatchedWorker,
    watchItems,
    workerFilter,
  };
}
