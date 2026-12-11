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
  NATIVE_FOLLOW_LATEST,
  type NativeFollow,
  nativeFollowGrew,
  nativeFollowLabel,
  nativeFollowScrolled,
  nativeWatchTools,
} from '@farmslot/protocol/client-cache';

import { useViewChoice } from '../../components/view-state';
import type { ArtifactHttpHeaders } from '../../lib/artifact-url';
import type { ConversationArtifactItem } from '../../lib/native-artifacts';
import {
  nativeAwayFromEnd,
  nativeFollowAction,
  type NativeTranscriptItem,
} from '../../lib/native-conversation';
import type { NativeDisplayMode } from '../../lib/native-display-mode';

import {
  type TranscriptRenderState,
  useTranscriptDerivedState,
} from './native-conversation-transcript-state';
import type { useNativeConversationController } from './use-native-conversation-controller';

export type { TranscriptRenderState } from './native-conversation-transcript-state';

type Controller = ReturnType<typeof useNativeConversationController>;

export interface UseNativeConversationTranscriptOptions {
  vm: Controller['viewModel'];
  actions: Controller['actions'];
  selected: boolean;
  cardSessionScope: string;
  displayMode: NativeDisplayMode;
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
  stopPending: () => void;
  editPending: () => void;
  respondToRequest: (id: string, response: Parameters<Controller['actions']['respond']>[1]) => void;
  handleJumpToLatest: () => void;
  scrollToArtifactEntry: (item: ConversationArtifactItem) => boolean;
  onLayout: (event: LayoutChangeEvent) => void;
  onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  onScrollBeginDrag: () => void;
  onScrollEndDrag: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  onMomentumScrollBegin: () => void;
  onMomentumScrollEnd: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  onContentSizeChange: (_width: number, height: number) => void;
}

interface LatestCellBindings {
  openFolds: ReadonlySet<number>;
  setFoldOpen: (updater: (current: Record<string, boolean>) => Record<string, boolean>) => void;
  actions: Controller['actions'];
  onSelect: (session: NativeSessionInfo) => void;
}

function useTranscriptFollowScroll(params: {
  cardSessionScope: string;
  entriesLength: number;
  latestRef: RefObject<LatestCellBindings>;
}) {
  const { cardSessionScope, entriesLength, latestRef } = params;
  const listRef = useRef<FlashListRef<NativeTranscriptItem>>(null);
  const [follow, setFollow] = useState(NATIVE_FOLLOW_LATEST);
  const followRef = useRef(follow);
  followRef.current = follow;
  const viewport = useRef({ offset: 0, height: 0, content: 0 });
  const layoutHeight = useRef(0);
  const disclosedRef = useRef(false);
  const autoScrolling = useRef(false);
  // A finger on the list, or the fling after it: the reader owns the position until it settles.
  const dragging = useRef(false);
  const flinging = useRef(false);
  const entryCount = useRef(entriesLength);

  const distanceFromEnd = useCallback(
    (contentHeight: number) => contentHeight - viewport.current.offset - viewport.current.height,
    [],
  );
  const disclose = useCallback(() => {
    disclosedRef.current = true;
  }, []);
  const scrollToLatest = useCallback((contentHeight: number) => {
    autoScrolling.current = nativeAwayFromEnd(
      contentHeight - viewport.current.offset - viewport.current.height,
    );
    void listRef.current?.scrollToEnd({ animated: false });
  }, []);
  const handleJumpToLatest = useCallback(() => {
    dragging.current = false;
    flinging.current = false;
    setFollow(NATIVE_FOLLOW_LATEST);
    // Instant, like Command Center: an animated scroll reports positions short of the end.
    scrollToLatest(viewport.current.content);
  }, [scrollToLatest]);

  useEffect(() => {
    entryCount.current = entriesLength;
    setFollow(NATIVE_FOLLOW_LATEST);
  }, [cardSessionScope]);

  useEffect(() => {
    const added = entriesLength - entryCount.current;
    entryCount.current = entriesLength;
    setFollow((current) => nativeFollowGrew(current, added));
  }, [entriesLength]);

  const reportFollow = useCallback(
    (state: NativeFollow) =>
      latestRef.current.actions.reportFollow({
        ...state,
        distanceFromEnd: distanceFromEnd(viewport.current.content),
      }),
    [distanceFromEnd, latestRef],
  );
  useEffect(() => reportFollow(follow), [follow, reportFollow]);

  // The bars around the list (live activity, read status, subagents) change its height: a reader
  // at the end stays there instead of the newest lines sliding under the composer.
  const onLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const height = event.nativeEvent.layout.height;
      const resized = layoutHeight.current !== 0 && layoutHeight.current !== height;
      layoutHeight.current = height;
      viewport.current.height = height;
      if (
        resized &&
        nativeFollowAction({
          following: followRef.current.following,
          userScrolling: dragging.current || flinging.current,
          disclosed: false,
        }) === 'pin'
      ) {
        scrollToLatest(viewport.current.content);
      }
    },
    [scrollToLatest],
  );
  const onScrollBeginDrag = useCallback(() => {
    autoScrolling.current = false;
    dragging.current = true;
    // Touching the list ends an earlier fling, even one whose end was never reported.
    flinging.current = false;
  }, []);
  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, layoutMeasurement } = event.nativeEvent;
      // Content height comes only from onContentSizeChange; Android can deliver older scroll sizes late.
      viewport.current = {
        ...viewport.current,
        offset: contentOffset.y,
        height: layoutMeasurement.height,
      };
      const distance = distanceFromEnd(viewport.current.content);
      if (autoScrolling.current) {
        if (!nativeAwayFromEnd(distance)) autoScrolling.current = false;
        reportFollow(followRef.current);
        return;
      }
      const next = nativeFollowScrolled(followRef.current, distance);
      reportFollow(next);
      setFollow((current) => nativeFollowScrolled(current, distance));
    },
    [distanceFromEnd, reportFollow],
  );
  // Where the reader let go decides the follow; a fling then keeps the position until it stops.
  const onScrollEndDrag = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      dragging.current = false;
      onScroll(event);
    },
    [onScroll],
  );
  const onMomentumScrollBegin = useCallback(() => {
    flinging.current = true;
  }, []);
  // The momentum's final offset, through the same follow rules as a scroll event: Android can drop
  // the last scroll event of a fling (scrollEventThrottle).
  const onMomentumScrollEnd = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      flinging.current = false;
      onScroll(event);
    },
    [onScroll],
  );
  const onContentSizeChange = useCallback(
    (_width: number, height: number) => {
      viewport.current.content = height;
      reportFollow(followRef.current);
      if (!nativeAwayFromEnd(distanceFromEnd(height))) autoScrolling.current = false;
      const action = nativeFollowAction({
        following: followRef.current.following,
        userScrolling: dragging.current || flinging.current,
        disclosed: disclosedRef.current,
      });
      if (action === 'recheck') {
        disclosedRef.current = false;
        const distance = distanceFromEnd(height);
        setFollow((current) => nativeFollowScrolled(current, distance));
      } else if (action === 'pin') {
        scrollToLatest(height);
      }
    },
    [distanceFromEnd, reportFollow, scrollToLatest],
  );

  return {
    listRef,
    follow,
    disclosedRef,
    disclose,
    handleJumpToLatest,
    onLayout,
    onScroll,
    onScrollBeginDrag,
    onScrollEndDrag,
    onMomentumScrollBegin,
    onMomentumScrollEnd,
    onContentSizeChange,
  };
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
  const stopPending = useCallback(() => {
    void latestRef.current.actions.stop();
  }, [latestRef]);
  const editPending = useCallback(() => {
    void latestRef.current.actions.edit();
  }, [latestRef]);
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
      stopPending,
      editPending,
      respondToRequest,
    }),
    [
      toggleThinking,
      toggleQuietTurn,
      toggleFold,
      implementPlan,
      submitCard,
      dismissCard,
      stopPending,
      editPending,
      respondToRequest,
    ],
  );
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
    entriesLength: vm.entries.length,
    latestRef,
  });
  const cellActions = useTranscriptCellActions({
    disclosedRef: scroll.disclosedRef,
    latestRef,
    setThinkingOverrides,
    setExpandedQuietTurns,
  });

  const scrollToArtifactEntry = useCallback(
    (item: ConversationArtifactItem): boolean => {
      const targetIndex = items.findIndex(
        (row) => row.kind === 'entry' && row.key === item.entryKey,
      );
      if (targetIndex < 0) return false;
      try {
        void scroll.listRef.current?.scrollToIndex({
          index: targetIndex,
          animated: true,
          viewPosition: 0.25,
        });
      } catch (error) {
        // Ignore scroll race when FlashList hasn't measured all rows yet.
        if (typeof __DEV__ !== 'undefined' && __DEV__) {
          console.warn('[native-conversation] scrollToIndex skipped before measurement:', error);
        }
      }
      return true;
    },
    [items, scroll.listRef],
  );

  const jumpLabel = selected ? nativeFollowLabel(scroll.follow) : undefined;

  return useMemo(
    () => ({
      listRef: scroll.listRef,
      items,
      listExtraData,
      renderStateRef,
      watchedToolsRef,
      follow: scroll.follow,
      jumpLabel,
      disclose: scroll.disclose,
      ...cellActions,
      handleJumpToLatest: scroll.handleJumpToLatest,
      scrollToArtifactEntry,
      onLayout: scroll.onLayout,
      onScroll: scroll.onScroll,
      onScrollBeginDrag: scroll.onScrollBeginDrag,
      onScrollEndDrag: scroll.onScrollEndDrag,
      onMomentumScrollBegin: scroll.onMomentumScrollBegin,
      onMomentumScrollEnd: scroll.onMomentumScrollEnd,
      onContentSizeChange: scroll.onContentSizeChange,
    }),
    [
      scroll.listRef,
      items,
      listExtraData,
      scroll.follow,
      jumpLabel,
      scroll.disclose,
      cellActions,
      scroll.handleJumpToLatest,
      scrollToArtifactEntry,
      scroll.onLayout,
      scroll.onScroll,
      scroll.onScrollBeginDrag,
      scroll.onScrollEndDrag,
      scroll.onMomentumScrollBegin,
      scroll.onMomentumScrollEnd,
      scroll.onContentSizeChange,
    ],
  );
}
