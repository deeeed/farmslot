import { useMemo } from 'react';
import { View } from 'react-native';

import { NATIVE_ATTACHMENT_MAX_COUNT, type NativeSessionInfo } from '@farmslot/protocol';

import { ResourceReadStatus } from '../../../components/ResourceReadStatus';
import type { ConversationArtifactItem } from '../../../lib/native-artifacts';
import type { NativeDisplayMode } from '../../../lib/native-display-mode';
import { ChatSessionMentionProvider } from '../../native-files/chat-session-mentions';
import type { RecentRecipeFrame } from '../live-capture-sources-model';
import type { NativeConversationScreenProps } from '../native-conversation-screen.types';
import { nativeStyles as styles } from '../styles/native-conversation.styles';
import type { NativeConversationCaptureModel } from '../use-native-conversation-capture';
import type { NativeConversationComposerModel } from '../use-native-conversation-composer';
import type { ConversationScreenMeta } from '../use-native-conversation-screen-meta';
import type { NativeConversationTranscriptModel } from '../use-native-conversation-transcript';
import { useNativeSessionActivity } from '../use-native-session-activity';
import { useNativeSessionOutline } from '../use-native-session-outline';
import { useNativeSkillActions } from '../use-native-skill-actions';

import { LivePlanCardsContext } from './live-plan-cards-context';
import { NativeActiveSubagentsStrip } from './NativeActiveSubagentsStrip';
import { NativeConversationComposer } from './NativeConversationComposer';
import { NativeConversationHeader } from './NativeConversationHeader';
import { NativeConversationModals } from './NativeConversationModals';
import { NativeConversationResumeFooter } from './NativeConversationResumeFooter';
import { NativeConversationTranscript } from './NativeConversationTranscript';
import { NativeRunProgressStrip } from './NativeRunProgressStrip';
import { NativeSessionActivitySheet } from './NativeSessionActivitySheet';
import { NativeSessionLauncher } from './NativeSessionLauncher';
import {
  NativeSessionRollover,
  type RolloverPanel,
  useRolloverPanel,
} from './NativeSessionRollover';

const NO_SESSIONS: readonly NativeSessionInfo[] = [];

export interface NativeConversationBodyProps {
  screenProps: NativeConversationScreenProps;
  displayMode: NativeDisplayMode;
  onCycleDisplayMode: () => void;
  meta: ConversationScreenMeta;
  transcript: NativeConversationTranscriptModel;
  capture: NativeConversationCaptureModel;
  composerState: NativeConversationComposerModel;
  recentRecipeFrames: readonly RecentRecipeFrame[];
  onSelectArtifact: (item: ConversationArtifactItem) => void;
  onLoadEarlier: () => void;
  onLoadOmitted: () => void;
  onRefresh: () => void;
  onRetryRun: () => void;
}

function renderReadStatus({ readObservations }: ConversationScreenMeta) {
  if (!readObservations.length) return null;
  return <ResourceReadStatus observations={readObservations} collapseWhenIdle />;
}

function renderHealthBanner(
  { screenProps, meta }: NativeConversationBodyProps,
  panel: RolloverPanel,
) {
  const vm = screenProps.viewModel;
  if (!screenProps.selected) return null;
  return (
    <NativeSessionRollover
      panel={panel}
      bannerHidden={vm.resume.available}
      sessions={screenProps.sessionInventory ?? NO_SESSIONS}
      ready={vm.writable}
      onRolledOver={screenProps.onRolledOver}
      session={vm.session}
      contextFill={meta.contextFill}
      onCompact={vm.writable ? meta.handleCompactContext : undefined}
      onNewSessionHere={meta.handleNewSessionFromContext}
    />
  );
}

function renderScreenModals(body: NativeConversationBodyProps, liveCaptureBaseDisabled: boolean) {
  const { screenProps, meta, capture, composerState, recentRecipeFrames, onSelectArtifact } = body;
  return (
    <NativeConversationModals
      vm={screenProps.viewModel}
      actions={screenProps.actions}
      artifactsOpen={meta.artifactsOpen}
      artifacts={meta.artifacts}
      onCloseArtifacts={meta.closeArtifacts}
      onSelectArtifact={onSelectArtifact}
      contextMeterOpen={meta.contextMeterOpen}
      contextFill={meta.contextFill}
      sessionAnalytics={meta.sessionAnalytics}
      onCloseContextMeter={meta.closeContextMeter}
      onCompactContext={meta.handleCompactContext}
      onNewSessionFromContext={meta.handleNewSessionFromContext}
      showComposerModals={Boolean(screenProps.selected && !screenProps.viewModel.resume.available)}
      attachOpen={capture.attachOpen}
      onCloseAttach={capture.closeAttach}
      onCaptureLiveScreen={
        capture.captureTriggerAction !== 'unavailable' && !liveCaptureBaseDisabled
          ? capture.handleTriggerScreenCapture
          : undefined
      }
      captureSheetOpen={capture.captureSheetOpen}
      liveSlotCapture={screenProps.liveSlotCapture}
      recentRecipeFrames={recentRecipeFrames}
      artifactAuthHeaders={screenProps.artifactAuthHeaders}
      onCaptureLiveFromSheet={capture.handleCaptureLiveFromSheet}
      onSelectRecipeFrameFromSheet={capture.handleSelectRecipeFrameFromSheet}
      onCloseCaptureSheet={capture.handleCloseCaptureSheet}
      onDismissCaptureSheet={capture.handleCaptureSheetDismiss}
      effectiveAnnotatorTarget={capture.effectiveAnnotatorTarget}
      activeLiveCapture={Boolean(capture.activeLiveCapture)}
      annotatingRecipeFrame={Boolean(capture.annotatingRecipeFrame)}
      supportsImageAttachments={capture.supportsImageAttachments}
      composerEditable={composerState.composerEditable}
      attachmentSlotsFull={capture.attachmentSlotsFull}
      liveCaptureSendDisabledReason={capture.liveCaptureSendDisabledReason}
      recipeFrameSendDisabledReason={capture.recipeFrameSendDisabledReason}
      onSendLiveCapture={capture.handleSendLiveCapture}
      onSendRecipeFrameFeedback={capture.handleSendRecipeFrameFeedback}
      onApplyVisualFeedback={capture.handleApplyVisualFeedback}
      onAddLiveCaptureToDraft={capture.handleAddLiveCaptureToDraft}
      onCloseAnnotator={capture.handleCloseAnnotator}
    />
  );
}

function computeCaptureFlags(body: NativeConversationBodyProps) {
  const { screenProps, capture, composerState } = body;
  const vm = screenProps.viewModel;
  const attachDisabled =
    !composerState.composerEditable ||
    composerState.voiceDictation.active ||
    Boolean(screenProps.liveSlotCapture?.capturing) ||
    !vm.multimodal?.supported ||
    (vm.attachments?.length ?? 0) >= NATIVE_ATTACHMENT_MAX_COUNT;
  const liveCaptureBaseDisabled = Boolean(
    capture.captureTriggerAction === 'unavailable' ||
    !vm.writable ||
    screenProps.liveSlotCapture?.capturing ||
    !vm.connected ||
    composerState.voiceDictation.active,
  );
  return { attachDisabled, liveCaptureBaseDisabled };
}

/** Active-session footer: running subagents strip plus the composer. */
function renderComposerFooter(
  body: NativeConversationBodyProps,
  attachDisabled: boolean,
  liveCaptureBaseDisabled: boolean,
) {
  const { screenProps, displayMode, meta, transcript, capture, composerState } = body;
  const { viewModel: vm, actions } = screenProps;
  const transparentBackground = screenProps.transparentBackground ?? false;
  return (
    <>
      <NativeActiveSubagentsStrip
        subagents={meta.sessionAnalytics?.subagents}
        activeSubagentCount={meta.sessionAnalytics?.activeSubagentCount}
        sessionState={vm.session?.state}
        onPress={meta.openContextMeter}
      />
      <NativeConversationComposer
        vm={vm}
        composerState={composerState}
        transparentBackground={transparentBackground}
        displayMode={displayMode}
        awayFromLatest={!transcript.follow.following}
        slashNotice={meta.slashNotice}
        hideQuickAsks={screenProps.hideQuickAsks ?? false}
        attachDisabled={attachDisabled}
        captureTriggerAction={capture.captureTriggerAction}
        liveCaptureDisabled={liveCaptureBaseDisabled || capture.attachOpen}
        liveSlotCapture={screenProps.liveSlotCapture}
        recentRecipeFrames={body.recentRecipeFrames}
        onOpenAttach={capture.openAttach}
        onTriggerScreenCapture={capture.handleTriggerScreenCapture}
        onCancelReply={() => actions.setReply(undefined)}
        onRemovePaste={actions.removePaste}
        onInlinePaste={actions.inlinePaste}
        onRemoveAttachment={actions.removeAttachment}
        onRetryAttachment={actions.retryAttachment}
        onAnnotateAttachment={capture.annotateAttachment}
        onJumpLatest={transcript.handleJumpToLatest}
        onOpenVoiceSettings={screenProps.onOpenVoiceSettings}
        onOpenQuickAsksSettings={screenProps.onOpenQuickAsksSettings}
        onOpenSlotEvidence={screenProps.onOpenSlotEvidence}
      />
    </>
  );
}

/**
 * Composes the NativeConversationScreen layout sections: modals, compact/launcher header,
 * read observations, run progress strip, launcher/transcript timeline, and resume/composer footer.
 */
export function NativeConversationBody(body: NativeConversationBodyProps) {
  const { screenProps, displayMode, onCycleDisplayMode, meta, transcript, composerState } = body;
  const { viewModel: vm, actions, selected, onSelect } = screenProps;
  const transparentBackground = screenProps.transparentBackground ?? false;
  const { attachDisabled, liveCaptureBaseDisabled } = computeCaptureFlags(body);
  const skillActions = useNativeSkillActions(vm, actions);
  const activity = useNativeSessionActivity(vm, screenProps.sessionWatches);
  const outline = useNativeSessionOutline(vm.session, vm.entries, !vm.workerLabel);
  const rollover = useRolloverPanel(vm.session, screenProps.onRolledOver);
  const interrupt = vm.canStop ? composerState.handleStop : undefined;
  const { onSelectArtifact } = body;
  const planCards = useMemo(
    () => ({ cards: meta.artifacts, onSelect: onSelectArtifact }),
    [meta.artifacts, onSelectArtifact],
  );

  return (
    <>
      {renderScreenModals(body, liveCaptureBaseDisabled)}
      {selected && activity.open && vm.session ? (
        <NativeSessionActivitySheet
          vm={vm}
          watches={activity.watches}
          onInterrupt={interrupt}
          onSteer={interrupt}
          controlsDisabled={!vm.writable || vm.busy}
          onClose={activity.close}
        />
      ) : null}
      <LivePlanCardsContext.Provider value={planCards}>
        <NativeConversationHeader
          selected={selected}
          transparentBackground={transparentBackground}
          inlineIdentity={screenProps.embedded ?? false}
          connected={vm.connected}
          session={vm.session}
          openingPrompt={vm.historyObservation.data?.openingPrompt}
          livenessSummary={meta.livenessSummary}
          activity={activity.header}
          workerLabel={vm.workerLabel}
          work={vm.work}
          error={vm.error}
          historyNotice={vm.historyNotice}
          hasRefreshError={Boolean(vm.historyObservation.error || vm.inventoryObservation.error)}
          hasInventoryError={Boolean(vm.inventoryObservation.error)}
          hasRunError={Boolean(vm.runObservation?.error)}
          displayMode={displayMode}
          artifactCount={meta.artifactCount}
          openDecisionCount={meta.openDecisionCount}
          contextFill={meta.contextFill}
          sessionAnalytics={meta.sessionAnalytics}
          watched={screenProps.watched ?? false}
          onToggleWatch={screenProps.onToggleWatch}
          onCycleDisplayMode={onCycleDisplayMode}
          onOpenArtifacts={meta.openArtifacts}
          onOpenContextMeter={meta.openContextMeter}
          loadingOmitted={Boolean(vm.historyObservation.loadingOmitted)}
          onLoadOmitted={body.onLoadOmitted}
          onOpenOutline={outline.open}
          onRefresh={body.onRefresh}
          onRetryRun={body.onRetryRun}
          skillsDisabled={!composerState.composerEditable}
          onInsertSkills={skillActions.insertSkills}
          onRollOver={rollover.show}
          onLoadSkills={skillActions.loadSkills}
        />
      </LivePlanCardsContext.Provider>
      {renderHealthBanner(body, rollover)}
      {renderReadStatus(meta)}
      {selected && vm.runProgress && !(screenProps.hideRunProgressStrip ?? false) ? (
        <NativeRunProgressStrip
          progress={vm.runProgress}
          error={vm.runProgressError}
          stale={vm.runProgressStale}
          onRetry={vm.connected && vm.runProgressError ? body.onRetryRun : undefined}
        />
      ) : null}
      <View style={styles.timeline}>
        {!selected ? (
          <NativeSessionLauncher
            creationViewModel={vm.creation}
            creationActions={actions.creation}
            sessions={vm.sessions}
            unavailable={vm.unavailable}
            ready={vm.ready}
            copilotNativeSession={screenProps.copilotNativeSession}
            copilotIdentityPending={screenProps.copilotIdentityPending ?? false}
            copilotLabel={screenProps.copilotLabel}
            onOpenCopilot={screenProps.onOpenCopilot}
            onSelect={onSelect}
          />
        ) : (
          <ChatSessionMentionProvider
            sessionId={vm.session?.id}
            executionNodeId={vm.session?.executionNodeId}
          >
            <NativeConversationTranscript
              transcript={transcript}
              profileId={vm.session?.profileId}
              openingPrompt={vm.historyObservation.data?.openingPrompt}
              events={vm.events}
              historyBefore={vm.historyObservation.data?.historyBefore}
              instructions={vm.session?.instructions}
              sessionScope={`${vm.session?.executionNodeId ?? ''}:${vm.session?.id ?? ''}`}
              historyStatus={vm.historyObservation.status}
              historyWindow={vm.historyWindow}
              outline={outline}
              onLoadEarlier={body.onLoadEarlier}
              openingPromptSnippet={vm.session?.openingPromptSnippet}
            />
          </ChatSessionMentionProvider>
        )}
      </View>
      {selected && vm.resume.available ? (
        <NativeConversationResumeFooter
          resumeViewModel={vm.resume}
          resumeActions={actions.resume}
          readOnly={!vm.writable && vm.connected}
          transparentBackground={transparentBackground}
          onSelect={onSelect}
        />
      ) : selected ? (
        renderComposerFooter(body, attachDisabled, liveCaptureBaseDisabled)
      ) : null}
    </>
  );
}
