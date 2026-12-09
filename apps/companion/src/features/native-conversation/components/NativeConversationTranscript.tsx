import { FlashList, type ListRenderItemInfo } from '@shopify/flash-list';
import { memo, useCallback, useMemo } from 'react';
import { Text, View } from 'react-native';

import type {
  NativeSessionEvent,
  NativeSessionInstructions,
  NativeSessionOpeningPrompt,
} from '@farmslot/protocol';
import { nativePlanOpen } from '@farmslot/protocol/client-cache';

import {
  type NativeTranscriptItem,
  nativeTranscriptItemKey,
  nativeTranscriptItemType,
} from '../../../lib/native-conversation';
import { resolveThinkingOpenForMode } from '../../../lib/native-display-mode';
import { nativeStyles as styles } from '../styles/native-conversation.styles';
import type {
  NativeConversationTranscriptModel,
  TranscriptRenderState,
} from '../use-native-conversation-transcript';

import { NativeJumpLatestPill } from './NativeJumpLatestPill';
import { NativeQuietTurnCard } from './NativeQuietTurnCard';
import { NativeRequestCard } from './NativeRequestCard';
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
  onReadEarlier?: () => void;
}

type CellActions = Pick<
  NativeConversationTranscriptModel,
  | 'watchedToolsRef'
  | 'disclose'
  | 'toggleThinking'
  | 'implementPlan'
  | 'submitCard'
  | 'dismissCard'
  | 'stopPending'
  | 'editPending'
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
      attachmentPreviewUris={current.sentAttachmentPreviews}
      supersededCard={current.supersededCardKeys.has(item.key)}
      canSubmitCard={current.canSendInput}
      cardSessionScope={current.cardSessionScope}
      cardReceipts={current.cardReceipts}
      onSubmitCard={cellActions.submitCard}
      onDismissCard={cellActions.dismissCard}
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
      steer={
        current.canSteerQueued
          ? { disabled: !current.writable || current.busy, onPress: cellActions.stopPending }
          : undefined
      }
      edit={
        current.canEdit
          ? { disabled: !current.writable || current.busy, onPress: cellActions.editPending }
          : undefined
      }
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
    stopPending,
    editPending,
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
        stopPending,
        editPending,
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
      }
    },
    [
      dismissCard,
      disclose,
      editPending,
      implementPlan,
      renderStateRef,
      respondToRequest,
      stopPending,
      submitCard,
      toggleFold,
      toggleQuietTurn,
      toggleThinking,
      watchedToolsRef,
    ],
  );
}

/** The space between conversation cells: the list has no gap of its own. */
function NativeTranscriptGap() {
  return <View style={styles.gap} />;
}

/**
 * Memoized FlashList transcript viewport plus floating jump-to-latest pill.
 * Keeps cell rendering referentially stable across streaming tokens via renderStateRef.
 */
export const NativeConversationTranscript = memo(function NativeConversationTranscript({
  transcript,
  profileId,
  openingPrompt,
  events,
  historyBefore,
  instructions,
  sessionScope,
  onReadEarlier,
}: NativeConversationTranscriptProps) {
  const renderItem = useTranscriptItemRenderer(transcript);
  const hasOriginHeader = Boolean(openingPrompt || instructions);
  const listHeader = useMemo(
    () =>
      profileId || hasOriginHeader ? (
        <View style={styles.listHeader}>
          {profileId ? (
            <Text testID="companion-native-session-profile" style={styles.muted}>
              Configuration: {profileId}
            </Text>
          ) : null}
          {hasOriginHeader ? (
            <NativeSessionOriginCard
              openingPrompt={openingPrompt}
              events={events ?? []}
              historyBefore={historyBefore}
              instructions={instructions}
              sessionScope={sessionScope ?? ''}
              onReadEarlier={onReadEarlier}
            />
          ) : null}
        </View>
      ) : null,
    [
      events,
      hasOriginHeader,
      historyBefore,
      instructions,
      onReadEarlier,
      openingPrompt,
      profileId,
      sessionScope,
    ],
  );

  return (
    <>
      {/* FlashList v2 measures its rows itself: no estimated item size. */}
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
        onScroll={transcript.onScroll}
        onScrollBeginDrag={transcript.onScrollBeginDrag}
        // The momentum's final offset, through the same follow rules as a scroll event: Android
        // can drop the last scroll event of a fling (scrollEventThrottle), and the reader would
        // otherwise stay marked away after flinging back to the end.
        onMomentumScrollEnd={transcript.onScroll}
        scrollEventThrottle={100}
        onContentSizeChange={transcript.onContentSizeChange}
      />
      <NativeJumpLatestPill label={transcript.jumpLabel} onPress={transcript.handleJumpToLatest} />
    </>
  );
});
