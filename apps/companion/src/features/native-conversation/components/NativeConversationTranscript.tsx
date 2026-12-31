import { FlashList, type ListRenderItemInfo } from '@shopify/flash-list';
import { memo, useCallback, useMemo, useRef } from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  nativeOriginalPrompt,
  type NativeSessionEvent,
  type NativeSessionInstructions,
  type NativeSessionOpeningPrompt,
  shouldShowOpeningPromptBanner,
} from '@farmslot/protocol';
import {
  LOAD_EARLIER_SCREENS,
  nativeCanLoadEarlier,
  nativeHistoryRequestFailed,
  type NativeHistoryWindowSummary,
  nativePlanOpen,
} from '@farmslot/protocol/client-cache';

import {
  type NativeTranscriptItem,
  nativeTranscriptItemKey,
  nativeTranscriptItemType,
} from '../../../lib/native-conversation';
import { resolveThinkingOpenForMode } from '../../../lib/native-display-mode';
import { VoiceClipCell } from '../../voice-clips/components/VoiceClipCell';
import { CardDraftsProvider } from '../card-drafts';
import { nativeStyles as styles } from '../styles/native-conversation.styles';
import { outlineStyles } from '../styles/native-outline.styles';
import type {
  NativeConversationTranscriptModel,
  TranscriptRenderState,
} from '../use-native-conversation-transcript';
import type { NativeSessionOutline } from '../use-native-session-outline';
import { useScrollPill } from '../use-scroll-pill';

import { NativeHistoryEdge } from './NativeHistoryEdge';
import { NativeJumpLatestPill } from './NativeJumpLatestPill';
import { NativeQuietTurnCard } from './NativeQuietTurnCard';
import { NativeRequestCard } from './NativeRequestCard';
import { NativeScrollNavigatorPill } from './NativeScrollNavigatorPill';
import { NativeSessionNavigatorOverlay } from './NativeSessionNavigatorOverlay';
import { NativeSessionOriginCard } from './NativeSessionOriginCard';
import { NativePendingMessageCard, NativeTimelineCard } from './NativeTimelineCard';
import { NativeWorkCard } from './NativeWorkCard';

export interface NativeConversationTranscriptProps {
  transcript: NativeConversationTranscriptModel;
  profileId?: string;
  openingPrompt?: NativeSessionOpeningPrompt;
  events?: readonly NativeSessionEvent[];
  historyBefore?: number;
  instructions?: NativeSessionInstructions;
  sessionScope?: string;
  historyStatus: string;
  historyWindow?: NativeHistoryWindowSummary;
  outline: NativeSessionOutline;
  /** The first words of the session, shown while its opening prompt is read. */
  openingPromptSnippet?: string;
  onLoadEarlier: () => void;
}

type CellActions = Pick<
  NativeConversationTranscriptModel,
  | 'watchedToolsRef'
  | 'disclose'
  | 'toggleThinking'
  | 'implementPlan'
  | 'submitCard'
  | 'dismissCard'
  | 'replyTo'
  | 'respondToRequest'
>;

function renderEntryCell(
  item: Extract<NativeTranscriptItem, { kind: 'entry' }>,
  current: TranscriptRenderState,
  cellActions: CellActions,
) {
  const implement = item.key === current.implementKey;
  const thinkingStreaming = current.streamingThinkingKeys.has(item.key);
  return (
    <NativeTimelineCard
      entry={item.entry}
      onDisclosure={cellActions.disclose}
      planOpen={nativePlanOpen(item, cellActions.watchedToolsRef.current)}
      assistantStreaming={current.streamingAssistantKey === item.key}
      thinkingStreaming={thinkingStreaming}
      thinkingOpen={resolveThinkingOpenForMode(
        item.key,
        thinkingStreaming,
        current.thinkingOverrides,
        current.displayMode,
      )}
      onToggleThinking={cellActions.toggleThinking}
      toolLive={current.liveToolKeys.has(item.key)}
      defaultToolExpanded={current.displayMode === 'verbose'}
      turnUsage={current.turnUsageByEntryKey.get(item.key)}
      implementing={implement && current.implementing}
      onImplement={implement ? cellActions.implementPlan : undefined}
      workspace={current.workspace}
      turnDiffs={current.turnDiffs}
      sessionState={item.entry.kind === 'changes' ? current.sessionState : undefined}
      resumesOnInput={current.resumesOnInput}
      attachmentPreviewUris={current.sentAttachmentPreviews}
      supersededCards={current.supersededCardKeys.get(item.key)}
      canSubmitCard={current.canSendInput}
      cardSessionScope={current.cardSessionScope}
      cardReceipts={current.cardReceipts}
      onSubmitCard={cellActions.submitCard}
      onDismissCard={cellActions.dismissCard}
      onReply={current.writable ? cellActions.replyTo : undefined}
      onNavigateCard={current.onNavigateCard}
      onOpenMediaItem={current.onOpenMediaItem}
      gatewayUrl={current.gatewayUrl}
      artifactAuthHeaders={current.artifactAuthHeaders}
    />
  );
}

function renderPendingCell(
  item: Extract<NativeTranscriptItem, { kind: 'pending' }>,
  current: TranscriptRenderState,
  cellActions: CellActions,
) {
  return (
    <NativePendingMessageCard
      // Keyed: a recycled cell never keeps another message's state.
      key={item.commandId}
      text={current.pendingText ?? ''}
      attachments={current.pendingAttachments}
      attachmentPreviewUris={current.sentAttachmentPreviews}
      delivery={current.delivery}
      onDisclosure={cellActions.disclose}
    />
  );
}

function renderRequestCell(
  item: Extract<NativeTranscriptItem, { kind: 'request' }>,
  current: TranscriptRenderState,
  cellActions: CellActions,
) {
  return (
    <NativeRequestCard
      // Keyed: its answers in progress belong to this request only.
      key={nativeTranscriptItemKey(item)}
      event={item.event}
      attempted={current.responses.includes(item.event.request?.id ?? '')}
      disabled={
        !current.writable ||
        current.busy ||
        item.event.generation !== current.generation ||
        (item.event.type === 'question.requested' ? !current.canAnswer : !current.canApprove)
      }
      respond={cellActions.respondToRequest}
    />
  );
}

function useTranscriptItemRenderer(transcript: NativeConversationTranscriptModel) {
  const {
    renderStateRef,
    watchedToolsRef,
    disclose,
    toggleThinking,
    toggleQuietTurn,
    toggleFold,
    implementPlan,
    submitCard,
    dismissCard,
    replyTo,
    respondToRequest,
  } = transcript;

  return useCallback(
    ({ item }: ListRenderItemInfo<NativeTranscriptItem>) => {
      const current = renderStateRef.current;
      const cellActions: CellActions = {
        watchedToolsRef,
        disclose,
        toggleThinking,
        implementPlan,
        submitCard,
        dismissCard,
        replyTo,
        respondToRequest,
      };
      switch (item.kind) {
        case 'quiet-turn':
          return (
            <NativeQuietTurnCard
              turnKey={item.turnKey}
              label={item.label}
              streaming={item.streaming}
              open={current.expandedQuietTurns.has(item.turnKey)}
              onToggle={toggleQuietTurn}
            />
          );
        case 'work':
          return (
            <NativeWorkCard
              foldKey={item.key}
              label={current.workFoldLabels.get(item.key) ?? item.label}
              open={current.openFolds.has(item.key)}
              onToggle={toggleFold}
            />
          );
        case 'entry':
          return renderEntryCell(item, current, cellActions);
        case 'pending':
          return renderPendingCell(item, current, cellActions);
        case 'request':
          return renderRequestCell(item, current, cellActions);
        case 'voice':
          // Keyed: a recycled cell never keeps another recording's sound.
          return <VoiceClipCell key={item.clipId} clipId={item.clipId} />;
      }
    },
    [
      dismissCard,
      disclose,
      implementPlan,
      renderStateRef,
      replyTo,
      respondToRequest,
      submitCard,
      toggleFold,
      toggleQuietTurn,
      toggleThinking,
      watchedToolsRef,
    ],
  );
}

const EMPTY_EVENTS: readonly NativeSessionEvent[] = [];

function useOpeningPromptVisible(
  openingPrompt: NativeSessionOpeningPrompt | undefined,
  events: readonly NativeSessionEvent[],
  historyBefore: number | undefined,
): boolean {
  const cacheRef = useRef<{
    openingPrompt: NativeSessionOpeningPrompt | undefined;
    historyBefore: number | undefined;
    firstEvent: NativeSessionEvent | undefined;
    lastEvent: NativeSessionEvent | undefined;
    length: number;
    visible: boolean;
  } | null>(null);

  if (!openingPrompt) {
    cacheRef.current = null;
    return false;
  }

  const prev = cacheRef.current;
  if (
    prev &&
    prev.openingPrompt === openingPrompt &&
    prev.historyBefore === historyBefore &&
    events.length >= prev.length &&
    prev.length > 0 &&
    events[0] === prev.firstEvent &&
    events[prev.length - 1] === prev.lastEvent
  ) {
    let sawCommand = false;
    for (let index = prev.length; index < events.length; index += 1) {
      const type = events[index]!.type;
      if (type === 'command.submitted' || type === 'command.accepted') {
        sawCommand = true;
        break;
      }
    }
    if (!sawCommand) {
      prev.length = events.length;
      prev.lastEvent = events[events.length - 1];
      return prev.visible;
    }
  }

  const visible = shouldShowOpeningPromptBanner({ openingPrompt, events, historyBefore });
  cacheRef.current = {
    openingPrompt,
    historyBefore,
    firstEvent: events[0],
    lastEvent: events[events.length - 1],
    length: events.length,
    visible,
  };
  return visible;
}

/** The space between conversation cells: the list has no gap of its own. */
function NativeTranscriptGap() {
  return <View style={styles.gap} />;
}

/** Older rows arriving above the reader do not move what they read. */
const KEEP_PLACE = {};

/** What stands above the first message: history limits, the profile and where the session began. */
function useTranscriptHeader({
  profileId,
  openingPrompt,
  events,
  historyBefore,
  instructions,
  sessionScope,
  historyWindow,
  transcript: { showStart, retryHistory },
}: NativeConversationTranscriptProps) {
  const showOpeningPrompt = useOpeningPromptVisible(
    openingPrompt,
    events ?? EMPTY_EVENTS,
    historyBefore,
  );
  const hasOriginHeader = Boolean(showOpeningPrompt || instructions);
  // Only an error or a limit draws something, so a streamed event does not redraw the header.
  const historyEdge =
    historyWindow?.earlierError || historyWindow?.atCapacity || historyWindow?.gap
      ? historyWindow
      : undefined;
  return useMemo(
    () =>
      profileId || hasOriginHeader || historyEdge ? (
        <View style={styles.listHeader}>
          <NativeHistoryEdge history={historyEdge} onRetry={retryHistory} onShowStart={showStart} />
          {profileId ? (
            <Text testID="companion-native-session-profile" style={styles.muted}>
              Configuration: {profileId}
            </Text>
          ) : null}
          {hasOriginHeader ? (
            <NativeSessionOriginCard
              openingPrompt={openingPrompt}
              showOpeningPrompt={showOpeningPrompt}
              instructions={instructions}
              sessionScope={sessionScope ?? ''}
              onReadEarlier={showStart}
            />
          ) : null}
        </View>
      ) : null,
    [
      hasOriginHeader,
      instructions,
      historyEdge,
      retryHistory,
      showStart,
      openingPrompt,
      profileId,
      sessionScope,
      showOpeningPrompt,
    ],
  );
}

/**
 * Memoized FlashList transcript viewport plus floating jump-to-latest pill.
 * Keeps cell rendering referentially stable across streaming tokens via renderStateRef.
 */
export const NativeConversationTranscript = memo(function NativeConversationTranscript(
  props: NativeConversationTranscriptProps,
) {
  const { transcript, historyStatus, historyWindow, outline, onLoadEarlier } = props;
  const renderItem = useTranscriptItemRenderer(transcript);
  const nearTop = nativeCanLoadEarlier(historyStatus, historyWindow);
  const { jumpTo, handleJumpToLatest } = transcript;
  const { pill, onScroll, scrollGestures } = useScrollPill(transcript);
  const { setTab } = outline;
  const jumpFromNavigator = useCallback(
    (sequence: number) => {
      // The navigator covers the conversation it points into.
      setTab('closed');
      pill.send('leave');
      jumpTo(sequence);
    },
    [jumpTo, pill, setTab],
  );
  const jumpToLatest = useCallback(() => {
    pill.send('leave');
    handleJumpToLatest();
  }, [handleJumpToLatest, pill]);
  const listHeader = useTranscriptHeader(props);
  const { openingPrompt, openingPromptSnippet } = props;
  const prompt = useMemo(
    () => nativeOriginalPrompt(openingPrompt, openingPromptSnippet),
    [openingPrompt, openingPromptSnippet],
  );

  return (
    <View style={outlineStyles.timeline}>
      {/* FlashList v2 measures its rows itself: no estimated item size. */}
      <CardDraftsProvider value={transcript.cardDrafts}>
        <FlashList
          ref={transcript.listRef}
          testID="companion-native-transcript"
          data={transcript.items}
          extraData={transcript.listExtraData}
          renderItem={renderItem}
          keyExtractor={nativeTranscriptItemKey}
          getItemType={nativeTranscriptItemType}
          ItemSeparatorComponent={NativeTranscriptGap}
          contentContainerStyle={styles.list}
          keyboardShouldPersistTaps="handled"
          ListHeaderComponent={listHeader}
          onLayout={transcript.onLayout}
          onScroll={onScroll}
          {...scrollGestures}
          scrollEventThrottle={100}
          onContentSizeChange={transcript.onContentSizeChange}
          maintainVisibleContentPosition={KEEP_PLACE}
          onStartReached={nearTop ? onLoadEarlier : undefined}
          onStartReachedThreshold={LOAD_EARLIER_SCREENS}
        />
      </CardDraftsProvider>
      {historyWindow?.loadingEarlier ? (
        <View
          testID="companion-native-history-loading"
          pointerEvents="none"
          style={outlineStyles.loading}
        >
          <Text style={styles.muted}>Loading earlier messages…</Text>
        </View>
      ) : null}
      {nativeHistoryRequestFailed(historyWindow) ? (
        <Pressable
          testID="companion-native-history-failed"
          accessibilityRole="button"
          accessibilityLabel={`Earlier messages did not load: ${historyWindow?.earlierError}. Retry`}
          style={outlineStyles.failed}
          onPress={transcript.retryHistory}
        >
          <Text style={[outlineStyles.error, outlineStyles.shrink]}>
            {`Earlier messages did not load: ${historyWindow?.earlierError}`}
          </Text>
          <Text style={outlineStyles.pillText}>Retry</Text>
        </Pressable>
      ) : null}
      {historyWindow?.totalEvents ? (
        <NativeScrollNavigatorPill pill={pill} onPress={outline.open} />
      ) : null}
      <NativeJumpLatestPill label={transcript.jumpLabel} onPress={jumpToLatest} />
      <NativeSessionNavigatorOverlay
        outline={outline}
        history={historyWindow}
        position={transcript.position}
        onJump={jumpFromNavigator}
        prompt={prompt}
        onLoadAll={transcript.loadAll}
        onCancelLoad={transcript.cancelLoad}
        onRetry={transcript.retryHistory}
      />
    </View>
  );
});
