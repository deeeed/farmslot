import AsyncStorage from '@react-native-async-storage/async-storage';
import type { FlashListRef } from '@shopify/flash-list';
import { useFocusEffect, useIsFocused, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type GestureResponderEvent, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  flattenTmuxWorkers,
  isTmuxWorkerWatched,
  Methods,
  type NativeSessionInfo,
  type NativeSessionListResult,
  reconcileTmuxWorkerWatchlist,
  removeTmuxWorkerWatchItem,
  type TmuxWorkerListResult,
  type TmuxWorkerRef,
  type TmuxWorkerSummary,
  type TmuxWorkerWatchEntry,
  type TmuxWorkerWatchItem,
  upsertTmuxWorkerWatchItem,
} from '@farmslot/protocol';
import { nativeObservationQuery, resourceQuery } from '@farmslot/protocol/client-cache';

import {
  CollapsibleHeaderBar,
  CollapsibleLargeTitle,
  CollapsibleSubBar,
  createAnimatedFlashList,
  useCollapsibleHeaderScroll,
} from '../../components/CollapsibleHeader';
import { ResourceReadStatus } from '../../components/ResourceReadStatus';
import { ScrollJumpControls } from '../../components/ScrollJumpControls';
import { LivePulseDot } from '../../components/ui/LivePulseDot';
import type { SegmentedControlOption } from '../../components/ui/segmented-control-model';
import { SegmentedControl } from '../../components/ui/SegmentedControl';
import { withViewState } from '../../components/view-state';
import { useCopilotController } from '../../features/copilot/use-copilot-controller';
import { useResourceQuery } from '../../hooks/useResourceQuery';
import { useShownMarker } from '../../hooks/useShownMarker';
import { triggerSelectionHaptic } from '../../lib/haptics';
import { getResourceCache, getResourceNativeOwnerId } from '../../lib/resource-cache';
import {
  buildCopilotCardModel,
  buildSessionListItems,
  buildSessionReadObservations,
  type CopilotCardModel,
  nativeSessionRouteParams,
  nativeSessionStateTone,
  nativeSessionTitle,
  partitionStandaloneNativeSessions,
  resolveLocalGatewayMachine,
  type SessionListItem,
  sessionsEmptyText,
  sessionTransportCounts,
  type SessionTransportFilter,
  shouldObserveNativeSessions,
  type WorkerPaneFilter,
} from '../../lib/sessions-screen';
import { colors, fonts, radii, spacing, tabularNums } from '../../lib/theme';
import {
  buildTmuxWorkerRows,
  filterTmuxWorkerNodes,
  tmuxWorkerNodeSummaryLabel,
  tmuxWorkerRefLabel,
  tmuxWorkerRouteParams,
  tmuxWorkerRouteParamsFromRef,
  tmuxWorkerStateLabel,
  tmuxWorkerStateTone,
  tmuxWorkerSubtitle,
  tmuxWorkerTitle,
  tmuxWorkerWatchEntrySubtitle,
  tmuxWorkerWatchEntryTitle,
} from '../../lib/tmux-workers';
import { useConnectionStore } from '../../store/connection';
import { useFeatureFlagsStore } from '../../store/feature-flags';
import { useFilterStore } from '../../store/filters';
import { useFleetStore } from '../../store/fleet';
import { useRunStore } from '../../store/runs';
import { useWatchlistStore } from '../../store/watchlist';
import {
  isNativeInWatchlist,
  type ResolvedWatchlistItem,
  resolveWatchlistItems,
  type WatchlistDestinationHref,
} from '../../store/watchlist-model';

const TERMINAL_WATCHLIST_STORAGE_KEY = 'farmslot:terminal-watchlist:v1';
const EMPTY_NATIVE_SESSIONS: readonly NativeSessionInfo[] = [];

function parseWatchItems(raw: string | null): TmuxWorkerWatchItem[] {
  if (!raw) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (item): item is TmuxWorkerWatchItem =>
      typeof item === 'object' &&
      item !== null &&
      typeof (item as TmuxWorkerWatchItem).id === 'string' &&
      typeof (item as TmuxWorkerWatchItem).nodeId === 'string' &&
      typeof (item as TmuxWorkerWatchItem).target === 'string' &&
      typeof (item as TmuxWorkerWatchItem).ref?.nodeId === 'string' &&
      typeof (item as TmuxWorkerWatchItem).ref?.target === 'string',
  );
}

function isFarmslotWorker(worker: TmuxWorkerSummary): boolean {
  return Boolean(worker.linkedSlotId || worker.linkedRunId || worker.linkedFamilyId);
}

function isFarmslotWatchEntry(entry: TmuxWorkerWatchEntry): boolean {
  return entry.worker
    ? isFarmslotWorker(entry.worker)
    : Boolean(entry.item.linkedSlotId || entry.item.linkedRunId || entry.item.linkedFamilyId);
}

function workerMatchesFilter(worker: TmuxWorkerSummary, filter: WorkerPaneFilter): boolean {
  if (filter === 'all') return true;
  const farmslot = isFarmslotWorker(worker);
  return filter === 'farmslot' ? farmslot : !farmslot;
}

function watchEntryMatchesFilter(entry: TmuxWorkerWatchEntry, filter: WorkerPaneFilter): boolean {
  if (filter === 'all') return true;
  const farmslot = isFarmslotWatchEntry(entry);
  return filter === 'farmslot' ? farmslot : !farmslot;
}

type TmuxWorkerItem = Extract<SessionListItem, { type: 'worker' }>;

const AnimatedSessionsList = createAnimatedFlashList<SessionListItem>();

const CopilotPinnedCard = React.memo(function CopilotPinnedCard({
  card,
  onPress,
}: {
  card: CopilotCardModel;
  onPress: () => void;
}) {
  return (
    <Pressable
      testID="sessions-copilot-card"
      style={[styles.copilotCard, card.active && styles.copilotCardActive]}
      onPress={onPress}
    >
      <View style={styles.workerTopRow}>
        <Text style={styles.workerTitle} numberOfLines={1}>
          ✦ {card.title}
        </Text>
        <View style={styles.pinnedBadge}>
          <Text style={styles.pinnedBadgeText}>pinned</Text>
        </View>
        <View
          style={[
            styles.statusBadge,
            card.statusTone === 'ok'
              ? styles.statusBadgeOk
              : card.statusTone === 'warn'
                ? styles.statusBadgeWarn
                : styles.statusBadgeMuted,
          ]}
        >
          <Text
            style={[
              styles.statusText,
              card.statusTone === 'ok'
                ? styles.statusTextOk
                : card.statusTone === 'warn'
                  ? styles.statusTextWarn
                  : styles.statusTextMuted,
            ]}
          >
            {card.statusLabel}
          </Text>
        </View>
      </View>
      {card.modelLine ? (
        <Text style={styles.workerRef} numberOfLines={1}>
          {card.modelLine}
        </Text>
      ) : null}
      {card.statusLine ? (
        <Text style={styles.workerStatus} numberOfLines={2}>
          {card.statusLine}
        </Text>
      ) : null}
    </Pressable>
  );
});

const NativeSessionCard = React.memo(function NativeSessionCard({
  session,
  watched,
  onPress,
  onToggleWatch,
}: {
  session: NativeSessionInfo;
  watched: boolean;
  onPress: (session: NativeSessionInfo) => void;
  onToggleWatch: (session: NativeSessionInfo, event?: GestureResponderEvent) => void;
}) {
  const stateTone = nativeSessionStateTone(session.state);
  return (
    <Pressable
      testID={`sessions-native-${session.id}`}
      style={[styles.workerCard, stateTone === 'ok' && styles.workerCardActive]}
      onPress={() => onPress(session)}
    >
      <View style={styles.workerTopRow}>
        <Text style={styles.workerTitle} numberOfLines={1}>
          {session.name?.trim() || nativeSessionTitle(session)}
        </Text>
        <Pressable
          testID="companion-session-watch-toggle"
          accessibilityRole="button"
          accessibilityState={{ selected: watched }}
          accessibilityLabel={watched ? 'Unpin session from watchlist' : 'Pin session to watchlist'}
          style={[styles.watchButton, watched && styles.watchButtonActive]}
          onPress={(event) => onToggleWatch(session, event)}
          hitSlop={8}
        >
          <Text style={styles.watchButtonText}>{watched ? '★' : '☆'}</Text>
        </Pressable>
        <View style={styles.nativeBadge}>
          <Text style={styles.nativeBadgeText}>native</Text>
        </View>
        <View
          style={[
            styles.statusBadge,
            stateTone === 'ok'
              ? styles.statusBadgeOk
              : stateTone === 'warn'
                ? styles.statusBadgeWarn
                : styles.statusBadgeMuted,
          ]}
        >
          <Text
            style={[
              styles.statusText,
              stateTone === 'ok'
                ? styles.statusTextOk
                : stateTone === 'warn'
                  ? styles.statusTextWarn
                  : styles.statusTextMuted,
            ]}
          >
            {session.state}
          </Text>
        </View>
      </View>
      <Text style={styles.workerRef} numberOfLines={1}>
        {session.executionNodeId} · {session.id}
      </Text>
      <Text style={styles.workerSubtitle} numberOfLines={2}>
        {session.cwd}
      </Text>
    </Pressable>
  );
});

const OrchestratorWatchCard = React.memo(function OrchestratorWatchCard({
  entry,
  onOpenHref,
  onRemove,
}: {
  entry: ResolvedWatchlistItem;
  onOpenHref: (href: WatchlistDestinationHref) => void;
  onRemove: (id: string, event?: GestureResponderEvent) => void;
}) {
  const isRun = entry.item.kind === 'run';
  const badgeStyle =
    entry.statusTone === 'running' || entry.statusTone === 'ok'
      ? styles.statusBadgeOk
      : entry.statusTone === 'warn' || entry.statusTone === 'fail'
        ? styles.statusBadgeWarn
        : styles.statusBadgeMuted;
  const badgeTextStyle =
    entry.statusTone === 'running' || entry.statusTone === 'ok'
      ? styles.statusTextOk
      : entry.statusTone === 'warn' || entry.statusTone === 'fail'
        ? styles.statusTextWarn
        : styles.statusTextMuted;

  return (
    <Pressable
      testID={`sessions-watch-${entry.item.id}`}
      style={[styles.watchCard, !entry.live && styles.watchCardStale]}
      onPress={() => {
        triggerSelectionHaptic();
        onOpenHref(entry.talkHref);
      }}
    >
      <View style={styles.workerTopRow}>
        {entry.pulsing ? <LivePulseDot color={colors.statusOk} active size={7} /> : null}
        <Text style={styles.workerTitle} numberOfLines={1}>
          {entry.title}
        </Text>
        <View style={isRun ? styles.pinnedBadge : styles.nativeBadge}>
          <Text style={isRun ? styles.pinnedBadgeText : styles.nativeBadgeText}>
            {isRun ? 'run' : 'native'}
          </Text>
        </View>
        <View style={[styles.statusBadge, badgeStyle]}>
          <Text style={[styles.statusText, badgeTextStyle]}>{entry.statusLabel}</Text>
        </View>
        <Pressable
          testID={`sessions-watch-unpin-${entry.item.id}`}
          accessibilityRole="button"
          accessibilityLabel={`Unpin ${entry.title}`}
          style={[styles.watchButton, styles.watchButtonActive]}
          onPress={(event) => onRemove(entry.item.id, event)}
          hitSlop={8}
        >
          <Text style={styles.watchButtonText}>★</Text>
        </Pressable>
      </View>
      {entry.subtitle ? (
        <Text style={styles.workerRef} numberOfLines={1}>
          {entry.subtitle}
        </Text>
      ) : null}
      {isRun && entry.timelineHref ? (
        <View style={styles.watchActionRow}>
          <Text style={styles.watchTalkHint}>Tap to talk</Text>
          <Pressable
            testID={`sessions-watch-timeline-${entry.item.runId}`}
            accessibilityRole="button"
            accessibilityLabel={`Open timeline for ${entry.title}`}
            style={styles.timelineChip}
            onPress={(event) => {
              event.stopPropagation();
              triggerSelectionHaptic();
              if (entry.timelineHref) onOpenHref(entry.timelineHref);
            }}
            hitSlop={6}
          >
            <Text style={styles.timelineChipText}>Timeline</Text>
          </Pressable>
        </View>
      ) : null}
    </Pressable>
  );
});

const WatchEntryCard = React.memo(function WatchEntryCard({
  entry,
  onOpen,
  onRemove,
}: {
  entry: TmuxWorkerWatchEntry;
  onOpen: (ref: TmuxWorkerRef, title?: string) => void;
  onRemove: (entry: TmuxWorkerWatchEntry, event?: GestureResponderEvent) => void;
}) {
  const title = tmuxWorkerWatchEntryTitle(entry);
  const subtitle = tmuxWorkerWatchEntrySubtitle(entry);
  return (
    <Pressable
      style={[styles.watchCard, !entry.live && styles.watchCardStale]}
      onPress={() => onOpen(entry.ref, title)}
    >
      <View style={styles.workerTopRow}>
        <Text style={styles.workerTitle} numberOfLines={1}>
          {title}
        </Text>
        <View
          style={[styles.statusBadge, entry.live ? styles.statusBadgeOk : styles.statusBadgeMuted]}
        >
          <Text
            style={[styles.statusText, entry.live ? styles.statusTextOk : styles.statusTextMuted]}
          >
            {entry.live ? 'live' : 'stale'}
          </Text>
        </View>
        <Pressable
          style={[styles.watchButton, styles.watchButtonActive]}
          onPress={(event) => onRemove(entry, event)}
          hitSlop={8}
        >
          <Text style={styles.watchButtonText}>★</Text>
        </Pressable>
      </View>
      <Text style={styles.workerRef} numberOfLines={1}>
        {entry.ref.nodeId} · {entry.ref.session} · {entry.ref.target}
      </Text>
      <Text style={styles.workerStatus} numberOfLines={1}>
        {entry.worker?.status.label ?? entry.item.statusLabel ?? 'last seen terminal'}
      </Text>
      {subtitle ? (
        <Text style={styles.workerSubtitle} numberOfLines={2}>
          {subtitle}
        </Text>
      ) : null}
    </Pressable>
  );
});

const WorkerRowCard = React.memo(function WorkerRowCard({
  item,
  watched,
  onOpen,
  onToggleWatch,
  onToggleSession,
}: {
  item: TmuxWorkerItem;
  watched: boolean;
  onOpen: (worker: TmuxWorkerSummary) => void;
  onToggleWatch: (worker: TmuxWorkerSummary, event?: GestureResponderEvent) => void;
  onToggleSession: (sessionKey: string) => void;
}) {
  const { worker } = item;
  const stateTone = tmuxWorkerStateTone(worker);
  const isSiblingRole = item.role !== 'primary';
  const isShell = item.isShell;
  const hasSiblings = item.siblingCount > 0;
  const window = worker.ref.window ?? '0';
  const pane = worker.ref.pane ?? '0';
  const paneLabel = `${window}:${pane}`;
  const windowName = worker.ref.windowName;
  const command = worker.command;
  const title = isSiblingRole
    ? windowName
      ? `${windowName} · ${command ?? `pane ${paneLabel}`}`
      : worker.title || command || `pane ${paneLabel}`
    : tmuxWorkerTitle(worker);

  return (
    <Pressable
      style={[
        styles.workerCard,
        isSiblingRole && styles.workerCardSibling,
        isShell && styles.workerCardShell,
        item.isActive && styles.workerCardActive,
      ]}
      onPress={() => onOpen(worker)}
    >
      {item.isActive ? <View style={styles.activeAccentBar} /> : null}
      <View style={styles.workerTopRow}>
        {item.isActive ? <LivePulseDot color={colors.statusOk} active size={7} /> : null}
        <Text style={styles.workerTitle} numberOfLines={1}>
          {title}
        </Text>
        <Pressable
          style={[styles.watchButton, watched && styles.watchButtonActive]}
          onPress={(event) => onToggleWatch(worker, event)}
          hitSlop={8}
        >
          <Text style={styles.watchButtonText}>{watched ? '★' : '☆'}</Text>
        </Pressable>
        <View
          style={[
            styles.statusBadge,
            stateTone === 'ok'
              ? styles.statusBadgeOk
              : stateTone === 'warn'
                ? styles.statusBadgeWarn
                : styles.statusBadgeMuted,
          ]}
        >
          <Text
            style={[
              styles.statusText,
              stateTone === 'ok'
                ? styles.statusTextOk
                : stateTone === 'warn'
                  ? styles.statusTextWarn
                  : styles.statusTextMuted,
            ]}
          >
            {tmuxWorkerStateLabel(worker)}
          </Text>
        </View>
      </View>
      <Text style={styles.workerRef} numberOfLines={1}>
        {tmuxWorkerRefLabel(worker, item.sessionPaneCount)}
      </Text>
      <Text style={styles.workerStatus} numberOfLines={1}>
        {worker.status.label}
        {worker.status.stale ? ' · stale' : ''}
      </Text>
      <Text style={styles.workerSubtitle} numberOfLines={2}>
        {tmuxWorkerSubtitle(worker)}
      </Text>
      {isShell ? (
        <View style={styles.shellBadge}>
          <Text style={styles.shellBadgeText}>shell</Text>
        </View>
      ) : null}
      {!isSiblingRole && hasSiblings ? (
        <Pressable
          style={styles.expandRow}
          onPress={() => onToggleSession(item.sessionKey)}
          hitSlop={8}
        >
          <Text style={styles.expandText}>
            {item.expanded
              ? `Hide ${item.siblingCount} other pane${item.siblingCount === 1 ? '' : 's'}`
              : `Show ${item.siblingCount} other pane${item.siblingCount === 1 ? '' : 's'}`}
          </Text>
          <Text style={styles.expandChevron}>{item.expanded ? '▾' : '▸'}</Text>
        </Pressable>
      ) : null}
    </Pressable>
  );
});

function WorkersScreen() {
  useShownMarker('companion-screen-terminals');
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const focused = useIsFocused();
  const status = useConnectionStore((s) => s.status);
  const principalId = useConnectionStore((s) => s.principalId);
  const filters = useFilterStore((s) => s.filters);
  const fleetSlots = useFleetStore((s) => s.fleet?.slots);
  const localGatewayMachine = useFleetStore((s) => resolveLocalGatewayMachine(s.fleet?.slots));
  const runs = useRunStore((s) => s.runs);
  const orchestratorWatchlistItems = useWatchlistStore((s) => s.items);
  const toggleNativeWatch = useWatchlistStore((s) => s.toggleNativeWatch);
  const removeOrchestratorWatchItem = useWatchlistStore((s) => s.removeItem);
  const [transportFilter, setTransportFilter] = useState<SessionTransportFilter>('all');
  const [workerFilter, setWorkerFilter] = useState<WorkerPaneFilter>('adhoc');
  const [showClosedNative, setShowClosedNative] = useState(false);
  const query = useMemo(
    () => resourceQuery<TmuxWorkerListResult>(Methods.TMUX_WORKER_LIST, {}),
    [],
  );
  const observeNative = shouldObserveNativeSessions(focused, transportFilter);
  const nativeOwner = useMemo(() => {
    void principalId;
    return getResourceNativeOwnerId();
  }, [principalId]);
  const nativeQuery = useMemo(
    () =>
      nativeOwner
        ? nativeObservationQuery<NativeSessionListResult>(
            Methods.NATIVE_SESSION_LIST,
            {},
            nativeOwner,
          )
        : undefined,
    [nativeOwner],
  );
  const live = useResourceQuery(focused ? query : undefined);
  const liveNative = useResourceQuery(observeNative ? nativeQuery : undefined);
  const liveCopilot = useCopilotController(observeNative);
  // Blur drops the subscription, not the rows: the hidden tab keeps its last list, so coming back
  // does not rebuild every row while the reread is in flight. The ref only ever holds a snapshot
  // this render already read, so writing it here is safe.
  const lastFocused = useRef(live);
  if (focused) lastFocused.current = live;
  const observation = focused ? live : lastFocused.current;
  const lastFocusedNative = useRef(liveNative);
  if (observeNative) lastFocusedNative.current = liveNative;
  const nativeObservation = observeNative ? liveNative : lastFocusedNative.current;
  const lastFocusedCopilot = useRef(liveCopilot.viewModel);
  if (observeNative) lastFocusedCopilot.current = liveCopilot.viewModel;
  const copilotVm = observeNative ? liveCopilot.viewModel : lastFocusedCopilot.current;
  const nodes = observation.data?.nodes ?? [];
  const [error, setError] = useState<string | null>(null);
  const refreshing = observation.status === 'loading';
  const [expandedSessions, setExpandedSessions] = useState<Set<string>>(() => new Set());
  const [watchItems, setWatchItems] = useState<TmuxWorkerWatchItem[]>([]);
  const [watchItemsLoaded, setWatchItemsLoaded] = useState(false);
  const watchItemsRef = useRef<TmuxWorkerWatchItem[]>([]);

  const saveWatchItems = useCallback((next: TmuxWorkerWatchItem[]) => {
    void AsyncStorage.setItem(TERMINAL_WATCHLIST_STORAGE_KEY, JSON.stringify(next)).catch((err) => {
      setError(
        `Failed to save terminal watchlist: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }, []);

  const persistWatchItems = useCallback(
    (next: TmuxWorkerWatchItem[]) => {
      watchItemsRef.current = next;
      setWatchItems(next);
      saveWatchItems(next);
    },
    [saveWatchItems],
  );

  const loadWatchItems = useCallback(async (): Promise<TmuxWorkerWatchItem[]> => {
    try {
      const loaded = parseWatchItems(await AsyncStorage.getItem(TERMINAL_WATCHLIST_STORAGE_KEY));
      return loaded;
    } catch (err) {
      // A corrupt local watchlist is recoverable: reset only this local cache so
      // the terminal page can still load and the operator can rebuild the list.
      console.warn('[terminals] resetting corrupt local watchlist', err);
      await AsyncStorage.removeItem(TERMINAL_WATCHLIST_STORAGE_KEY);
      return [];
    }
  }, []);

  const toggleSession = useCallback((sessionKey: string) => {
    setExpandedSessions((prev) => {
      const next = new Set(prev);
      if (next.has(sessionKey)) next.delete(sessionKey);
      else next.add(sessionKey);
      return next;
    });
  }, []);

  const refresh = useCallback(() => getResourceCache()?.retry(query), [query]);
  useEffect(() => {
    if (!watchItemsLoaded || observation.status !== 'ready' || !observation.data) return;
    const next = reconcileTmuxWorkerWatchlist(
      watchItemsRef.current,
      flattenTmuxWorkers(observation.data.nodes),
    ).map((entry) => entry.item);
    if (
      watchItemsRef.current.length === next.length &&
      JSON.stringify(watchItemsRef.current) === JSON.stringify(next)
    )
      return;
    persistWatchItems(next);
  }, [observation, persistWatchItems, watchItemsLoaded]);
  useFocusEffect(
    useCallback(() => {
      let active = true;
      setWatchItemsLoaded(false);
      void loadWatchItems().then((loaded) => {
        if (!active) return;
        watchItemsRef.current = loaded;
        setWatchItems(loaded);
        setWatchItemsLoaded(true);
      });
      return () => {
        active = false;
      };
    }, [loadWatchItems]),
  );

  const machineFilteredNodes = useMemo(
    () => filterTmuxWorkerNodes(nodes, filters),
    [filters, nodes],
  );
  const machineFilteredWorkers = useMemo(
    () => flattenTmuxWorkers(machineFilteredNodes),
    [machineFilteredNodes],
  );
  const filteredNodes = useMemo(
    () =>
      machineFilteredNodes
        .map((node) => ({
          ...node,
          workers: node.workers.filter((worker) => workerMatchesFilter(worker, workerFilter)),
        }))
        .filter((node) => !node.ok || node.workers.length > 0),
    [machineFilteredNodes, workerFilter],
  );
  const workerFilterCounts = useMemo(() => {
    const farmslot = machineFilteredWorkers.filter(isFarmslotWorker).length;
    return {
      adhoc: machineFilteredWorkers.length - farmslot,
      all: machineFilteredWorkers.length,
      farmslot,
    };
  }, [machineFilteredWorkers]);
  const watchEntries = useMemo(
    () =>
      reconcileTmuxWorkerWatchlist(watchItems, machineFilteredWorkers).filter((entry) =>
        watchEntryMatchesFilter(entry, workerFilter),
      ),
    [machineFilteredWorkers, watchItems, workerFilter],
  );
  const copilotCard = useMemo(
    () => buildCopilotCardModel(copilotVm.runtime, copilotVm.connected, copilotVm.loading),
    [copilotVm.connected, copilotVm.loading, copilotVm.runtime],
  );
  const rawNativeSessions = nativeObservation.data?.sessions ?? EMPTY_NATIVE_SESSIONS;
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
  const nativeSessions = useMemo(
    () =>
      showClosedNative ? [...activeNativeSessions, ...closedNativeSessions] : activeNativeSessions,
    [activeNativeSessions, closedNativeSessions, showClosedNative],
  );
  const transportCounts = useMemo(
    () =>
      sessionTransportCounts({
        copilotActive: copilotCard.active,
        nativeCount: nativeSessions.length,
        tmuxCount: workerFilterCounts.all,
      }),
    [copilotCard.active, nativeSessions.length, workerFilterCounts.all],
  );
  const workerRows = useMemo(
    () => buildTmuxWorkerRows(filteredNodes, expandedSessions),
    [expandedSessions, filteredNodes],
  );
  const resolvedOrchestratorWatchItems = useMemo(
    () =>
      resolveWatchlistItems(orchestratorWatchlistItems, {
        runs,
        slots: fleetSlots,
        nativeSessions: rawNativeSessions,
      }),
    [fleetSlots, orchestratorWatchlistItems, rawNativeSessions, runs],
  );
  const copilotEnabled = useFeatureFlagsStore((s) => s.flags.copilot);
  const items = useMemo((): SessionListItem[] => {
    const built = buildSessionListItems({
      transportFilter,
      copilotCard,
      nativeSessions,
      closedNativeCount: closedNativeSessions.length,
      orchestratorWatchItems: resolvedOrchestratorWatchItems,
      watchEntries,
      workerRows,
    });
    return copilotEnabled ? built : built.filter((item) => item.type !== 'copilot-pinned');
  }, [
    closedNativeSessions.length,
    copilotCard,
    copilotEnabled,
    nativeSessions,
    resolvedOrchestratorWatchItems,
    transportFilter,
    watchEntries,
    workerRows,
  ]);

  const openCopilot = useCallback(() => {
    router.push(copilotCard.pathname);
  }, [copilotCard.pathname, router]);

  const openNativeSessions = useCallback(() => {
    router.push('/native');
  }, [router]);

  const openNativeSession = useCallback(
    (session: NativeSessionInfo) => {
      router.push({
        pathname: '/native',
        params: nativeSessionRouteParams(session),
      });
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

  const toggleWatchedWorker = useCallback(
    (worker: TmuxWorkerSummary, event?: GestureResponderEvent) => {
      event?.stopPropagation();
      const current = watchItemsRef.current;
      const next = isTmuxWorkerWatched(current, worker.ref)
        ? removeTmuxWorkerWatchItem(current, worker.ref)
        : upsertTmuxWorkerWatchItem(current, worker);
      persistWatchItems(next);
    },
    [persistWatchItems],
  );

  const openWatchlistHref = useCallback(
    (href: WatchlistDestinationHref) => {
      router.push(href);
    },
    [router],
  );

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

  const removeWatchedEntry = useCallback(
    (entry: TmuxWorkerWatchEntry, event?: GestureResponderEvent) => {
      event?.stopPropagation();
      persistWatchItems(removeTmuxWorkerWatchItem(watchItemsRef.current, entry.ref));
    },
    [persistWatchItems],
  );

  const renderItem = useCallback(
    ({ item }: { item: SessionListItem }) => {
      if (item.type === 'copilot-pinned') {
        return <CopilotPinnedCard card={item.card} onPress={openCopilot} />;
      }
      if (item.type === 'native-header') {
        return (
          <View style={styles.watchHeader}>
            <View style={styles.nativeHeaderText}>
              <Text style={styles.watchTitle}>Native sessions</Text>
              <Text style={styles.watchHint}>
                {item.count === 0
                  ? 'No active standalone native conversations.'
                  : 'Tap a conversation to continue.'}
              </Text>
            </View>
            <View style={styles.nativeHeaderActions}>
              {closedNativeSessions.length > 0 ? (
                <Pressable
                  testID="sessions-toggle-closed"
                  style={[styles.refreshButton, showClosedNative && styles.filterButtonActive]}
                  onPress={() => setShowClosedNative((prev) => !prev)}
                >
                  <Text
                    style={[
                      styles.filterButtonText,
                      showClosedNative && styles.filterButtonTextActive,
                    ]}
                  >
                    {showClosedNative
                      ? `Hide closed (${closedNativeSessions.length})`
                      : `Show closed (${closedNativeSessions.length})`}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                testID="sessions-new-native"
                style={styles.refreshButton}
                onPress={openNativeSessions}
              >
                <Text style={styles.refreshText}>+ New</Text>
              </Pressable>
            </View>
          </View>
        );
      }
      if (item.type === 'native-session') {
        return (
          <NativeSessionCard
            session={item.session}
            watched={isNativeInWatchlist(
              orchestratorWatchlistItems,
              item.session.executionNodeId,
              item.session.id,
            )}
            onPress={openNativeSession}
            onToggleWatch={toggleWatchedNativeSession}
          />
        );
      }
      if (item.type === 'watch-header') {
        return (
          <View testID="sessions-watchlist-header" style={styles.watchHeader}>
            <View>
              <Text style={styles.watchTitle}>Watchlist</Text>
              <Text style={styles.watchHint}>
                Local only. Pin runs, native sessions, or tmux panes for 1-tap access.
              </Text>
            </View>
            <Text style={styles.watchCount}>{item.count}</Text>
          </View>
        );
      }
      if (item.type === 'orchestrator-watch') {
        return (
          <OrchestratorWatchCard
            entry={item.entry}
            onOpenHref={openWatchlistHref}
            onRemove={removeWatchedOrchestratorItem}
          />
        );
      }
      if (item.type === 'watch-entry') {
        return (
          <WatchEntryCard entry={item.entry} onOpen={openWorkerRef} onRemove={removeWatchedEntry} />
        );
      }
      if (item.type === 'header') {
        return (
          <View style={styles.headerRow}>
            <Text style={styles.headerTitle}>{item.node.nodeId}</Text>
            <Text
              style={[styles.headerMeta, !item.node.ok && styles.headerError]}
              numberOfLines={1}
            >
              {tmuxWorkerNodeSummaryLabel(item.node)}
            </Text>
          </View>
        );
      }
      if (item.type === 'window') {
        const nameSuffix = item.windowName ? ` · ${item.windowName}` : '';
        return (
          <View style={styles.windowRow}>
            <Text style={styles.windowLabel} numberOfLines={1}>
              window {item.window}
              {nameSuffix}
            </Text>
            <Text style={styles.windowMeta} numberOfLines={1}>
              {item.paneCount} pane{item.paneCount === 1 ? '' : 's'}
            </Text>
          </View>
        );
      }
      return (
        <WorkerRowCard
          item={item}
          watched={isTmuxWorkerWatched(watchItems, item.worker.ref)}
          onOpen={openWorker}
          onToggleWatch={toggleWatchedWorker}
          onToggleSession={toggleSession}
        />
      );
    },
    [
      closedNativeSessions.length,
      openCopilot,
      openNativeSession,
      openNativeSessions,
      openWatchlistHref,
      openWorker,
      openWorkerRef,
      orchestratorWatchlistItems,
      removeWatchedEntry,
      removeWatchedOrchestratorItem,
      showClosedNative,
      toggleSession,
      toggleWatchedNativeSession,
      toggleWatchedWorker,
      watchItems,
    ],
  );

  const empty = sessionsEmptyText({
    connected: status === 'connected',
    transportFilter,
    workerFilter,
    totalNodeCount: nodes.length,
    filteredNodeCount: filteredNodes.length,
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

  const listRef = useRef<FlashListRef<SessionListItem>>(null);
  const [measuredSubBarHeight, setMeasuredSubBarHeight] = useState(72);
  const {
    scrollY,
    subBarOffset,
    contentHeight,
    viewportHeight,
    scrollHandler,
    onContentSizeChange,
    onLayout,
    reset,
  } = useCollapsibleHeaderScroll({
    subBarHeight: measuredSubBarHeight,
  });

  useEffect(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
    reset();
  }, [reset, transportFilter, workerFilter]);

  const scrollToTop = useCallback(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: true });
  }, []);

  const scrollToBottom = useCallback(() => {
    listRef.current?.scrollToEnd({ animated: true });
  }, []);

  const transportOptions = useMemo<readonly SegmentedControlOption<SessionTransportFilter>[]>(
    () => [
      {
        value: 'all',
        label: transportFilter !== 'tmux' ? `All ${transportCounts.all}` : 'All',
        testID: 'sessions-filter-all',
      },
      {
        value: 'native',
        label: transportFilter !== 'tmux' ? `Native ${transportCounts.native}` : 'Native',
        testID: 'sessions-filter-native',
      },
      {
        value: 'tmux',
        label: `Tmux ${transportCounts.tmux}`,
        testID: 'sessions-filter-tmux',
      },
    ],
    [transportCounts.all, transportCounts.native, transportCounts.tmux, transportFilter],
  );

  const workerFilterOptions = useMemo<readonly SegmentedControlOption<WorkerPaneFilter>[]>(
    () => [
      {
        value: 'adhoc',
        label: `Non-Farmslot ${workerFilterCounts.adhoc}`,
      },
      {
        value: 'farmslot',
        label: `Farmslot ${workerFilterCounts.farmslot}`,
      },
      {
        value: 'all',
        label: `All tmux ${workerFilterCounts.all}`,
      },
    ],
    [workerFilterCounts.adhoc, workerFilterCounts.all, workerFilterCounts.farmslot],
  );

  const listHeader = useMemo(
    () => (
      <View>
        <View style={{ height: measuredSubBarHeight }} />
        <CollapsibleLargeTitle title="Sessions" scrollY={scrollY} />
      </View>
    ),
    [measuredSubBarHeight, scrollY],
  );

  const headerRetrySlot =
    observation.status !== 'ready' && status === 'connected' ? (
      <Pressable style={styles.refreshButton} onPress={() => void refresh()} disabled={refreshing}>
        <Text style={styles.refreshText}>{refreshing ? 'Reading…' : 'Retry'}</Text>
      </Pressable>
    ) : null;

  return (
    <View testID="companion-screen-terminals" collapsable={false} style={styles.container}>
      {/* Sessions does not expose the global filter button, so suppress filter persistence errors here. */}
      <CollapsibleHeaderBar
        title="Sessions"
        scrollY={scrollY}
        rightSlot={headerRetrySlot}
        showFilterError={false}
        onPressTitle={scrollToTop}
      />
      {readObservations.length > 0 ? (
        <ResourceReadStatus observations={readObservations} collapseWhenIdle />
      ) : null}
      {error ? <Text style={styles.errorText}>{error}</Text> : null}
      <View style={styles.listViewport}>
        <CollapsibleSubBar
          subBarOffset={subBarOffset}
          maxHeight={measuredSubBarHeight}
          onMeasuredHeight={setMeasuredSubBarHeight}
          style={styles.subBarPadding}
        >
          <View style={styles.filterRow}>
            <SegmentedControl
              size="sm"
              options={transportOptions}
              value={transportFilter}
              onChange={setTransportFilter}
              style={styles.segmentedControl}
            />
          </View>
          {transportFilter !== 'native' ? (
            <View style={styles.filterRow}>
              <SegmentedControl
                size="sm"
                options={workerFilterOptions}
                value={workerFilter}
                onChange={setWorkerFilter}
                style={styles.segmentedControl}
              />
            </View>
          ) : null}
        </CollapsibleSubBar>
        <AnimatedSessionsList
          ref={listRef}
          data={items}
          getItemType={(item) => item.type}
          keyExtractor={(item, index) => {
            if (item.type === 'copilot-pinned') return 'copilot-pinned';
            if (item.type === 'native-header') return 'native-header';
            if (item.type === 'native-session') {
              return `native:${item.session.executionNodeId}:${item.session.id}`;
            }
            if (item.type === 'watch-header') return 'watch-header';
            if (item.type === 'orchestrator-watch')
              return `orchestrator-watch:${item.entry.item.id}`;
            if (item.type === 'watch-entry') return `watch:${item.entry.id}`;
            if (item.type === 'header') return `node:${item.node.nodeId}`;
            if (item.type === 'window') return `window:${item.windowKey}`;
            return `worker:${item.worker.ref.nodeId}:${item.worker.ref.target}:${index}`;
          }}
          renderItem={renderItem}
          onScroll={scrollHandler}
          onContentSizeChange={onContentSizeChange}
          onLayout={onLayout}
          scrollEventThrottle={16}
          ListHeaderComponent={listHeader}
          ListEmptyComponent={<Text style={styles.emptyText}>{empty}</Text>}
          ListFooterComponent={
            <View
              testID="companion-screen-terminals-end"
              accessible
              collapsable={false}
              accessibilityLabel="End of Sessions"
              style={styles.captureEndMarker}
            />
          }
          contentContainerStyle={[
            styles.listContent,
            { paddingBottom: styles.listContent.paddingBottom + insets.bottom },
          ]}
        />
        <ScrollJumpControls
          scrollY={scrollY}
          contentHeight={contentHeight}
          viewportHeight={viewportHeight}
          onScrollToTop={scrollToTop}
          onScrollToBottom={scrollToBottom}
          hasTabBar
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  captureEndMarker: { height: 1 },
  container: { flex: 1, backgroundColor: colors.bgBase },
  listViewport: { flex: 1, overflow: 'hidden' },
  subBarPadding: { paddingTop: spacing.xs },
  refreshButton: {
    backgroundColor: colors.bgCard,
    borderRadius: radii.lg,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  refreshText: { color: colors.accent, fontWeight: '600', fontSize: 12 },
  filterRow: {
    flexDirection: 'row',
    gap: spacing.xs,
    paddingBottom: spacing.xs,
    paddingHorizontal: spacing.md,
  },
  segmentedControl: {
    flex: 1,
  },
  filterButtonActive: {
    backgroundColor: colors.accent + '18',
    borderColor: colors.accent,
  },
  filterButtonText: {
    ...tabularNums,
    color: colors.textSecondary,
    fontFamily: fonts.mono,
    fontSize: 11,
    fontWeight: '600',
  },
  filterButtonTextActive: { color: colors.accent },
  errorText: { color: colors.statusFail, paddingHorizontal: spacing.md, paddingBottom: spacing.sm },
  listContent: { paddingHorizontal: spacing.md, paddingBottom: spacing.lg },
  emptyText: { color: colors.textMuted, padding: spacing.lg, textAlign: 'center' },
  watchHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs,
    justifyContent: 'space-between',
    paddingBottom: spacing.xs,
    paddingTop: spacing.sm,
  },
  nativeHeaderText: { flex: 1 },
  nativeHeaderActions: { alignItems: 'center', flexDirection: 'row', gap: spacing.xs },
  watchTitle: { color: colors.textPrimary, fontWeight: '600', fontSize: 14 },
  watchHint: { color: colors.textMuted, fontSize: 11, marginTop: 2 },
  watchCount: {
    ...tabularNums,
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: 12,
  },
  watchCard: {
    backgroundColor: colors.bgCard,
    borderColor: colors.accent,
    borderRadius: radii.lg,
    borderWidth: 1,
    marginBottom: spacing.sm,
    padding: spacing.md,
  },
  watchCardStale: {
    borderColor: colors.bgCard,
    opacity: 0.78,
  },
  watchActionRow: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: spacing.xs + 2,
  },
  watchTalkHint: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
  },
  timelineChip: {
    backgroundColor: colors.accent + '18',
    borderColor: colors.accent + '66',
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: 2,
  },
  timelineChipText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  copilotCard: {
    backgroundColor: colors.bgCard,
    borderColor: colors.accent + '66',
    borderRadius: radii.lg,
    borderWidth: 1,
    marginBottom: spacing.sm,
    marginTop: spacing.xs,
    padding: spacing.md,
  },
  copilotCardActive: {
    borderColor: colors.accent,
  },
  pinnedBadge: {
    backgroundColor: colors.accent + '18',
    borderColor: colors.accent + '66',
    borderRadius: radii.lg,
    borderWidth: 1,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
  },
  pinnedBadgeText: {
    color: colors.accent,
    fontFamily: fonts.mono,
    fontSize: 9,
    textTransform: 'uppercase',
  },
  nativeBadge: {
    backgroundColor: colors.statusOk + '14',
    borderColor: colors.statusOk + '55',
    borderRadius: radii.lg,
    borderWidth: 1,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
  },
  nativeBadgeText: {
    color: colors.statusOk,
    fontFamily: fonts.mono,
    fontSize: 9,
    textTransform: 'uppercase',
  },
  watchButton: {
    alignItems: 'center',
    borderColor: colors.bgCard,
    borderRadius: radii.lg,
    borderWidth: 1,
    height: 28,
    justifyContent: 'center',
    width: 28,
  },
  watchButtonActive: {
    borderColor: colors.statusWarn,
    backgroundColor: colors.statusWarn + '18',
  },
  watchButtonText: {
    color: colors.statusWarn,
    fontSize: 14,
    fontWeight: '700',
  },
  headerRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'space-between',
    paddingHorizontal: spacing.xs,
    paddingTop: spacing.md,
    paddingBottom: spacing.xs,
  },
  headerTitle: { color: colors.textPrimary, fontWeight: '600', fontSize: 13 },
  headerMeta: {
    ...tabularNums,
    color: colors.textMuted,
    flex: 1,
    fontFamily: fonts.mono,
    fontSize: 11,
    textAlign: 'right',
  },
  headerError: { color: colors.statusWarn },
  workerCard: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.lg,
    borderWidth: 1,
    marginBottom: spacing.sm,
    padding: spacing.md,
    paddingLeft: spacing.md,
    position: 'relative',
    overflow: 'hidden',
  },
  workerCardSibling: {
    marginLeft: spacing.md,
    backgroundColor: colors.bgBase,
    borderStyle: 'dashed',
  },
  workerCardShell: {
    opacity: 0.55,
  },
  workerCardActive: {
    borderColor: colors.statusOk,
  },
  windowRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    marginLeft: spacing.md,
    marginBottom: spacing.xs,
  },
  windowLabel: {
    color: colors.textSecondary,
    fontFamily: fonts.mono,
    fontSize: 11,
    fontWeight: '600',
  },
  windowMeta: {
    ...tabularNums,
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: 10,
  },
  shellBadge: {
    alignSelf: 'flex-start',
    backgroundColor: colors.bgCard,
    borderColor: colors.textMuted,
    borderRadius: radii.lg,
    borderWidth: 1,
    marginTop: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: 1,
  },
  shellBadgeText: {
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: 9,
    textTransform: 'uppercase',
  },
  activeAccentBar: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    width: 3,
    backgroundColor: colors.statusOk,
  },
  expandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: spacing.sm,
    paddingTop: spacing.xs,
    borderTopWidth: 1,
    borderTopColor: colors.bgCard,
  },
  expandText: {
    color: colors.accent,
    fontFamily: fonts.mono,
    fontSize: 11,
  },
  expandChevron: {
    color: colors.accent,
    fontSize: 12,
  },
  workerTopRow: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm },
  workerTitle: { color: colors.textPrimary, flex: 1, fontWeight: '600', fontSize: 15 },
  statusBadge: {
    backgroundColor: colors.accent + '22',
    borderColor: colors.accent,
    borderRadius: radii.lg,
    borderWidth: 1,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
  },
  statusBadgeOk: { borderColor: colors.statusOk, backgroundColor: colors.statusOk + '18' },
  statusBadgeWarn: { borderColor: colors.statusWarn, backgroundColor: colors.statusWarn + '18' },
  statusBadgeMuted: { borderColor: colors.accent, backgroundColor: colors.accent + '22' },
  statusText: {
    color: colors.accent,
    fontFamily: fonts.mono,
    fontSize: 10,
    textTransform: 'uppercase',
  },
  statusTextOk: { color: colors.statusOk },
  statusTextWarn: { color: colors.statusWarn },
  statusTextMuted: { color: colors.accent },
  workerRef: {
    color: colors.textSecondary,
    fontFamily: fonts.mono,
    fontSize: 11,
    marginTop: 2,
  },
  workerStatus: { color: colors.textSecondary, fontSize: 12, marginTop: spacing.xs },
  workerSubtitle: {
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: 11,
    marginTop: spacing.xs,
  },
});

export default withViewState(WorkersScreen);
