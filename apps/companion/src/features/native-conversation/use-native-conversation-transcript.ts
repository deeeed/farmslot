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
  type NativeFollow,
  nativeFollowLabel,
  nativeWatchTools,
} from '@farmslot/protocol/client-cache';

import { useViewChoice } from '../../components/view-state';
import type { ArtifactHttpHeaders } from '../../lib/artifact-url';
import type { ConversationArtifactItem } from '../../lib/native-artifacts';
import type { NativeTranscriptItem } from '../../lib/native-conversation';
import type { NativeDisplayMode } from '../../lib/native-display-mode';

import {
  type TranscriptRenderState,
  useTranscriptDerivedState,
} from './native-conversation-transcript-state';
import type { useNativeConversationController } from './use-native-conversation-controller';
import {
  type TranscriptScrollGestures,
  useTranscriptFollowScroll,
} from './use-transcript-follow-scroll';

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
    reportFollow: actions.reportFollow,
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
      scrollGestures: scroll.scrollGestures,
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
      scroll.scrollGestures,
      scroll.onContentSizeChange,
    ],
  );
}
