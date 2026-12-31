import type { FlashListRef } from '@shopify/flash-list';
import {
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { LayoutChangeEvent, NativeScrollEvent, NativeSyntheticEvent } from 'react-native';

import {
  type InteractiveCardTarget,
  type InteractiveMediaItem,
  type NativeSessionInfo,
  viewToggleMapField,
} from '@farmslot/protocol';
import {
  LOAD_EARLIER_SCREENS,
  nativeCanLoadEarlier,
  type NativeFollow,
  nativeFollowLabel,
  nativeWatchTools,
} from '@farmslot/protocol/client-cache';
import { composerReplyTarget } from '@farmslot/protocol/native-session-models/composer-extras';

import { useViewChoice } from '../../components/view-state';
import type { ArtifactHttpHeaders } from '../../lib/artifact-url';
import { triggerSelectionHaptic } from '../../lib/haptics';
import type { ConversationArtifactItem } from '../../lib/native-artifacts';
import type { NativeTranscriptItem } from '../../lib/native-conversation';
import type { NativeDisplayMode } from '../../lib/native-display-mode';

import { type CardDrafts, useCardDrafts } from './card-drafts';
import {
  type TranscriptRenderState,
  useTranscriptDerivedState,
} from './native-conversation-transcript-state';
import type { useNativeConversationController } from './use-native-conversation-controller';
import {
  type TranscriptScrollGestures,
  useTranscriptFollowScroll,
} from './use-transcript-follow-scroll';
import { transcriptRowFor, useTranscriptJump } from './use-transcript-jump';
import { type TranscriptPosition, useTranscriptPosition } from './use-transcript-position';

export type { TranscriptRenderState } from './native-conversation-transcript-state';

type Controller = ReturnType<typeof useNativeConversationController>;

export interface UseNativeConversationTranscriptOptions {
  vm: Controller['viewModel'];
  actions: Controller['actions'];
  selected: boolean;
  cardSessionScope: string;
  displayMode: NativeDisplayMode;
  /** Undelivered recordings of this conversation, joined by commas. */
  voiceClipIds: string;
  onSelect: (session: NativeSessionInfo) => void;
  onNavigateCard?: (target: InteractiveCardTarget) => void;
  onOpenMediaItem?: (item: InteractiveMediaItem) => void;
  gatewayUrl?: string;
  artifactAuthHeaders?: ArtifactHttpHeaders;
}

export interface NativeConversationTranscriptModel {
  listRef: RefObject<FlashListRef<NativeTranscriptItem> | null>;
  items: NativeTranscriptItem[];
  listExtraData: Record<string, unknown>;
  renderStateRef: RefObject<TranscriptRenderState>;
  watchedToolsRef: RefObject<Set<number>>;
  follow: NativeFollow;
  /** What the reader entered in the cards of this conversation and has not sent. */
  cardDrafts: CardDrafts;
  jumpLabel: string | undefined;
  disclose: () => void;
  toggleThinking: (key: number, nextOpen: boolean) => void;
  toggleQuietTurn: (turnKey: string) => void;
  toggleFold: (key: number) => void;
  implementPlan: (plan: string) => void;
  submitCard: (
    cardKey: string,
    replyText: string,
    summary: string,
  ) => ReturnType<Controller['actions']['submitCard']>;
  dismissCard: (cardKey: string) => void;
  /** Quotes this message in the next one sent. */
  replyTo: (author: 'user' | 'assistant', label: string, text: string) => void;
  respondToRequest: (id: string, response: Parameters<Controller['actions']['respond']>[1]) => void;
  handleJumpToLatest: () => void;
  scrollToArtifactEntry: (item: ConversationArtifactItem) => boolean;
  /** Shows the row of a journal sequence, loading its history first when needed. */
  jumpTo: (sequence: number) => void;
  showStart: () => void;
  /** Loads the whole session around the reader, who stays where they are. */
  loadAll: () => void;
  cancelLoad: () => void;
  /** Runs the older-history load that failed once more. */
  retryHistory: () => void;
  position: TranscriptPosition;
  onLayout: (event: LayoutChangeEvent) => void;
  onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  scrollGestures: TranscriptScrollGestures;
  onContentSizeChange: (_width: number, height: number) => void;
}

interface LatestCellBindings {
  openFolds: ReadonlySet<number>;
  setFoldOpen: (updater: (current: Record<string, boolean>) => Record<string, boolean>) => void;
  actions: Controller['actions'];
  onSelect: (session: NativeSessionInfo) => void;
}

function useTranscriptCellActions(params: {
  disclosedRef: MutableRefObject<boolean>;
  latestRef: RefObject<LatestCellBindings>;
  setThinkingOverrides: Dispatch<SetStateAction<Record<string, boolean>>>;
  setExpandedQuietTurns: Dispatch<SetStateAction<ReadonlySet<string>>>;
}) {
  const { disclosedRef, latestRef, setThinkingOverrides, setExpandedQuietTurns } = params;

  const toggleThinking = useCallback(
    (key: number, nextOpen: boolean) => {
      disclosedRef.current = true;
      setThinkingOverrides((current) => ({ ...current, [String(key)]: nextOpen }));
    },
    [disclosedRef, setThinkingOverrides],
  );
  const toggleQuietTurn = useCallback(
    (turnKey: string) => {
      disclosedRef.current = true;
      setExpandedQuietTurns((current) => {
        const next = new Set(current);
        if (!next.delete(turnKey)) next.add(turnKey);
        return next;
      });
    },
    [disclosedRef, setExpandedQuietTurns],
  );
  const toggleFold = useCallback(
    (key: number) => {
      disclosedRef.current = true;
      const { openFolds, setFoldOpen } = latestRef.current;
      setFoldOpen((current) => ({ ...current, [key]: !openFolds.has(key) }));
    },
    [disclosedRef, latestRef],
  );
  const implementPlan = useCallback(
    (plan: string) => {
      const { actions, onSelect } = latestRef.current;
      void actions.resume.implement(plan).then((session) => {
        if (session) onSelect(session);
      });
    },
    [latestRef],
  );
  const submitCard = useCallback(
    (cardKey: string, replyText: string, summary: string) =>
      latestRef.current.actions.submitCard(cardKey, replyText, summary),
    [latestRef],
  );
  const dismissCard = useCallback(
    (cardKey: string) => {
      latestRef.current.actions.dismissCard(cardKey);
    },
    [latestRef],
  );
  const replyTo = useCallback(
    (author: 'user' | 'assistant', label: string, text: string) => {
      triggerSelectionHaptic();
      latestRef.current.actions.setReply(composerReplyTarget(author, label, text));
    },
    [latestRef],
  );
  const respondToRequest = useCallback(
    (id: string, response: Parameters<Controller['actions']['respond']>[1]) => {
      void latestRef.current.actions.respond(id, response);
    },
    [latestRef],
  );

  return useMemo(
    () => ({
      toggleThinking,
      toggleQuietTurn,
      toggleFold,
      implementPlan,
      submitCard,
      dismissCard,
      replyTo,
      respondToRequest,
    }),
    [
      toggleThinking,
      toggleQuietTurn,
      toggleFold,
      implementPlan,
      submitCard,
      dismissCard,
      replyTo,
      respondToRequest,
    ],
  );
}

/** Time the list needs to settle after a page arrived, before its place is read. */
const SETTLE_MS = 300;

/**
 * The list reports reaching its start once. A page that folds away into a few rows leaves the
 * reader there with no further report, so the next one loads from here.
 */
function useOlderHistoryAtTop(
  vm: Controller['viewModel'],
  isNearTop: (screens: number) => boolean,
  loadEarlier: () => Promise<void>,
): void {
  const ready = nativeCanLoadEarlier(vm.historyObservation.status, vm.historyWindow);
  const earliest = vm.historyWindow?.earliestLoadedSequence;
  useEffect(() => {
    if (!ready) return;
    const timer = setTimeout(() => {
      if (isNearTop(LOAD_EARLIER_SCREENS)) void loadEarlier();
    }, SETTLE_MS);
    return () => clearTimeout(timer);
  }, [ready, earliest, isNearTop, loadEarlier]);
}

/** Going to a row wherever it is (folded, unloaded or far away), and knowing which one is read. */
function useTranscriptNavigation(params: {
  vm: Controller['viewModel'];
  actions: Controller['actions'];
  items: NativeConversationTranscriptModel['items'];
  scope: string;
  scroll: ReturnType<typeof useTranscriptFollowScroll>;
  setFoldOpen: LatestCellBindings['setFoldOpen'];
  setExpandedQuietTurns: Dispatch<SetStateAction<ReadonlySet<string>>>;
}) {
  const { vm, actions, items, scope, scroll, setFoldOpen, setExpandedQuietTurns } = params;
  const openFold = useCallback(
    (fold: number) => setFoldOpen((current) => ({ ...current, [fold]: true })),
    [setFoldOpen],
  );
  const openQuietTurn = useCallback(
    (turnKey: string) => setExpandedQuietTurns((current) => new Set(current).add(turnKey)),
    [setExpandedQuietTurns],
  );
  const { loadFromStart, loadStartWindow, cancelEarlierLoad, loadEarlier } = actions;
  const { jumpTo, cancelLoad } = useTranscriptJump({
    listRef: scroll.listRef,
    scope,
    rows: vm.rows,
    items,
    history: vm.historyObservation,
    leaveEnd: scroll.leaveEnd,
    openFold,
    openQuietTurn,
    loadStartWindow,
    loadFromStart,
    cancelEarlierLoad,
  });
  const showStart = useCallback(() => jumpTo(0), [jumpTo]);
  const loadAll = useCallback(() => void loadFromStart(), [loadFromStart]);
  const failedLoad = vm.historyWindow?.failedEarlierLoad;
  const retryHistory = useCallback(() => {
    if (failedLoad === 'window') showStart();
    else if (failedLoad === 'start') void loadFromStart();
    else void loadEarlier();
  }, [failedLoad, loadEarlier, loadFromStart, showStart]);
  const rowsRef = useRef(vm.rows);
  rowsRef.current = vm.rows;
  const scrollToArtifactEntry = useCallback(
    (item: ConversationArtifactItem): boolean => {
      if (transcriptRowFor(rowsRef.current, item.entryKey)?.key !== item.entryKey) return false;
      jumpTo(item.entryKey);
      return true;
    },
    [jumpTo],
  );

  const position = useTranscriptPosition();
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const { listRef, onScroll: followScroll } = scroll;
  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      followScroll(event);
      const first = itemsRef.current[listRef.current?.getFirstVisibleIndex() ?? -1];
      if (first && 'key' in first) position.set(first.key);
    },
    [followScroll, listRef, position],
  );
  useOlderHistoryAtTop(vm, scroll.isNearTop, actions.loadEarlier);
  const history = useMemo(
    () => ({ jumpTo, showStart, loadAll, cancelLoad, retryHistory, scrollToArtifactEntry }),
    [jumpTo, showStart, loadAll, cancelLoad, retryHistory, scrollToArtifactEntry],
  );
  return { history, position, onScroll };
}

/**
 * Owns transcript list projection, fold/thinking/quiet-turn disclosure state, and
 * FlashList follow/auto-scroll tracking for NativeConversationScreen.
 */
export function useNativeConversationTranscript(
  options: UseNativeConversationTranscriptOptions,
): NativeConversationTranscriptModel {
  const { vm, actions, selected, cardSessionScope, displayMode, onSelect } = options;
  const watchedToolsRef = useRef(new Set<number>());
  const [foldOpen, setFoldOpen] = useViewChoice(viewToggleMapField('folds'));
  const [thinkingOverrides, setThinkingOverrides] = useState<Record<string, boolean>>({});
  const [expandedQuietTurns, setExpandedQuietTurns] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  useEffect(() => {
    watchedToolsRef.current = new Set();
    setThinkingOverrides({});
    setExpandedQuietTurns(new Set());
  }, [cardSessionScope]);

  const live = vm.historyObservation.status === 'ready';
  useEffect(() => {
    nativeWatchTools(vm.rows, watchedToolsRef.current, live);
  }, [vm.rows, live]);

  // The view state reads a new object each render; its content is what changes the list.
  const foldChoices = JSON.stringify(foldOpen);
  const { items, openFolds, listExtraData, renderState } = useTranscriptDerivedState({
    vm,
    displayMode,
    cardSessionScope,
    foldOpen,
    foldChoices,
    expandedQuietTurns,
    thinkingOverrides,
    watchedToolsRef,
    voiceClipIds: options.voiceClipIds,
    onNavigateCard: options.onNavigateCard,
    onOpenMediaItem: options.onOpenMediaItem,
    gatewayUrl: options.gatewayUrl,
    artifactAuthHeaders: options.artifactAuthHeaders,
  });

  // Read at press time, so the cells' handlers stay the same objects and memoized cells hold.
  const latestRef = useRef<LatestCellBindings>({ openFolds, setFoldOpen, actions, onSelect });
  latestRef.current = { openFolds, setFoldOpen, actions, onSelect };
  const renderStateRef = useRef(renderState);
  renderStateRef.current = renderState;

  const scroll = useTranscriptFollowScroll({
    cardSessionScope,
    entries: vm.entries,
    reportFollow: actions.reportFollow,
  });
  const cellActions = useTranscriptCellActions({
    disclosedRef: scroll.disclosedRef,
    latestRef,
    setThinkingOverrides,
    setExpandedQuietTurns,
  });

  const { history, position, onScroll } = useTranscriptNavigation({
    vm,
    actions,
    items,
    scope: cardSessionScope,
    scroll,
    setFoldOpen,
    setExpandedQuietTurns,
  });

  const cardDrafts = useCardDrafts(cardSessionScope);
  const jumpLabel = selected ? nativeFollowLabel(scroll.follow) : undefined;

  return useMemo(
    () => ({
      listRef: scroll.listRef,
      items,
      listExtraData,
      renderStateRef,
      watchedToolsRef,
      follow: scroll.follow,
      cardDrafts,
      jumpLabel,
      disclose: scroll.disclose,
      ...cellActions,
      handleJumpToLatest: scroll.handleJumpToLatest,
      ...history,
      position,
      onLayout: scroll.onLayout,
      onScroll,
      scrollGestures: scroll.scrollGestures,
      onContentSizeChange: scroll.onContentSizeChange,
    }),
    [
      scroll.listRef,
      items,
      listExtraData,
      scroll.follow,
      cardDrafts,
      jumpLabel,
      scroll.disclose,
      cellActions,
      scroll.handleJumpToLatest,
      history,
      position,
      scroll.onLayout,
      onScroll,
      scroll.scrollGestures,
      scroll.onContentSizeChange,
    ],
  );
}
