import { memo, useCallback } from 'react';
import { Pressable, Text, View } from 'react-native';

import { nativeDeliveryLabel } from '@farmslot/protocol/client-cache';
import { canSteerAllQueuedFollowUps } from '@farmslot/protocol/native-session-models/queued-followups';

import type { CompanionDraftAttachment } from '../../../lib/native-attachments';
import type { NativeDisplayMode } from '../../../lib/native-display-mode';
import type { SlotLiveScreenshotBridge } from '../../slot-workspace/use-slot-live-screenshot';
import type { CaptureTriggerAction, RecentRecipeFrame } from '../live-capture-sources-model';
import { nativeStyles as styles } from '../styles/native-conversation.styles';
import type { NativeConversationComposerModel } from '../use-native-conversation-composer';
import type { useNativeConversationController } from '../use-native-conversation-controller';

import { NativeAttachmentPreviewStrip } from './NativeAttachmentBar';
import { ComposerCaptureErrorBanner, ComposerInputRow } from './NativeComposerControls';
import { NativePasteChips, NativeReplyBanner } from './NativeComposerExtras';
import { NativeLiveActivityPill } from './NativeLiveActivityPill';
import { NativeQueuedFollowUpsStrip } from './NativeQueuedFollowUpsStrip';
import { NativeQuickSteerBar } from './NativeQuickSteerBar';
import { NativeSlashCommandBar } from './NativeSlashCommandBar';
import { NativeVoiceDictationBar } from './NativeVoiceDictationBar';

type Controller = ReturnType<typeof useNativeConversationController>;

export interface NativeConversationComposerProps {
  vm: Controller['viewModel'];
  composerState: NativeConversationComposerModel;
  transparentBackground: boolean;
  displayMode: NativeDisplayMode;
  awayFromLatest: boolean;
  slashNotice: string;
  hideQuickAsks: boolean;
  attachDisabled: boolean;
  captureTriggerAction: CaptureTriggerAction;
  liveCaptureDisabled: boolean;
  liveSlotCapture?: SlotLiveScreenshotBridge;
  recentRecipeFrames: readonly RecentRecipeFrame[];
  onOpenAttach: () => void;
  onTriggerScreenCapture: () => void;
  onCancelReply: () => void;
  onRemovePaste: (id: string) => void;
  onInlinePaste: (id: string) => void;
  onRemoveAttachment: (attachmentId: string) => void;
  onRetryAttachment: (attachmentId: string) => void;
  onAnnotateAttachment: (attachmentId: string) => void;
  onJumpLatest: () => void;
  onOpenVoiceSettings?: () => void;
  onOpenQuickAsksSettings?: () => void;
  onOpenSlotEvidence?: () => void;
}

interface ComposerStatusBannersProps {
  vm: Controller['viewModel'];
  composerState: NativeConversationComposerModel;
  displayMode: NativeDisplayMode;
  slashNotice: string;
  attachDisabled: boolean;
  liveSlotCapture?: SlotLiveScreenshotBridge;
  onRemoveAttachment: (attachmentId: string) => void;
  onRetryAttachment: (attachmentId: string) => void;
  onAnnotate: (attachment: CompanionDraftAttachment) => void;
  onPickPhotoFromError: () => void;
  onOpenEvidenceFromError?: () => void;
}

function ComposerStatusBanners({
  vm,
  composerState,
  displayMode,
  slashNotice,
  attachDisabled,
  liveSlotCapture,
  onRemoveAttachment,
  onRetryAttachment,
  onAnnotate,
  onPickPhotoFromError,
  onOpenEvidenceFromError,
}: ComposerStatusBannersProps) {
  return (
    <>
      {!vm.writable && vm.connected ? (
        <Text testID="companion-native-read-only" style={styles.muted}>
          Read-only: no live input owner
        </Text>
      ) : null}
      {vm.pending ? (
        <View style={styles.pendingRow}>
          <Text testID="companion-native-delivery" style={[styles.muted, { flex: 1 }]}>
            {nativeDeliveryLabel(vm.receipt)}
          </Text>
          {vm.canRetry ? (
            <Pressable
              testID="companion-native-retry"
              accessibilityRole="button"
              disabled={!vm.writable || vm.busy}
              style={styles.compactAction}
              onPress={composerState.handleRetryPending}
            >
              <Text style={styles.compactActionText}>Retry</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      <NativeQueuedFollowUpsStrip
        items={vm.queuedFollowUps ?? []}
        attachments={vm.queuedAttachments}
        attachmentPreviewUris={vm.sentAttachmentPreviews}
        disabled={!vm.writable || vm.busy}
        onSteer={vm.canStop ? composerState.handleStop : undefined}
        onCancel={composerState.handleCancelQueued}
        onEdit={composerState.handleEditQueued}
        onSteerAll={
          canSteerAllQueuedFollowUps(vm.session, vm.queuedFollowUps ?? [], vm.requests)
            ? composerState.handleSteerAllQueued
            : undefined
        }
      />
      {composerState.composer.showInterruptUnavailableNote ? (
        <Text testID="companion-native-interrupt-unavailable" style={styles.composerNote}>
          Interruption unavailable for this session.
        </Text>
      ) : null}
      {vm.attachments?.length ? (
        <NativeAttachmentPreviewStrip
          attachments={vm.attachments}
          onRemove={onRemoveAttachment}
          onRetry={onRetryAttachment}
          onAnnotate={composerState.composerEditable ? onAnnotate : undefined}
        />
      ) : null}
      {vm.multimodal && !vm.multimodal.supported && vm.session ? (
        <Text testID="companion-native-attach-unsupported" style={styles.composerNote}>
          {vm.multimodal.reason ?? 'Attachments unavailable for this model.'}
        </Text>
      ) : null}
      {liveSlotCapture?.unavailableReason ? (
        <ComposerCaptureErrorBanner
          reason={liveSlotCapture.unavailableReason}
          attachDisabled={attachDisabled}
          onPickPhoto={onPickPhotoFromError}
          onOpenEvidence={onOpenEvidenceFromError}
          onDismiss={liveSlotCapture.dismissError}
        />
      ) : null}
      {composerState.slashMatches.length > 0 ? (
        <NativeSlashCommandBar
          matches={composerState.slashMatches}
          currentMode={displayMode}
          onSelect={composerState.handleSelectSlashCommand}
        />
      ) : null}
      {slashNotice ? (
        <Text testID="companion-native-slash-notice" style={styles.slashNotice}>
          {slashNotice}
        </Text>
      ) : null}
    </>
  );
}

/**
 * Memoized active conversation composer: delivery/error banners, attachment tray,
 * slash-command bar, live activity pill, quick-steer chips, voice dictation bar, and input row.
 */
export const NativeConversationComposer = memo(function NativeConversationComposer(
  props: NativeConversationComposerProps,
) {
  const { vm, composerState, liveSlotCapture, onOpenAttach, onOpenSlotEvidence } = props;
  const { voiceDictation } = composerState;
  const transcribingDictation = voiceDictation.phase === 'transcribing';

  const handleAnnotate = useCallback(
    (attachment: CompanionDraftAttachment) => props.onAnnotateAttachment(attachment.attachmentId),
    [props.onAnnotateAttachment],
  );
  const handlePickPhotoFromCaptureError = useCallback(() => {
    liveSlotCapture?.dismissError();
    onOpenAttach();
  }, [liveSlotCapture, onOpenAttach]);
  const handleOpenEvidenceFromCaptureError = useCallback(() => {
    liveSlotCapture?.dismissError();
    onOpenSlotEvidence?.();
  }, [liveSlotCapture, onOpenSlotEvidence]);

  return (
    <View style={[styles.composer, props.transparentBackground && styles.composerTransparent]}>
      <ComposerStatusBanners
        vm={vm}
        composerState={composerState}
        displayMode={props.displayMode}
        slashNotice={props.slashNotice}
        attachDisabled={props.attachDisabled}
        liveSlotCapture={liveSlotCapture}
        onRemoveAttachment={props.onRemoveAttachment}
        onRetryAttachment={props.onRetryAttachment}
        onAnnotate={handleAnnotate}
        onPickPhotoFromError={handlePickPhotoFromCaptureError}
        onOpenEvidenceFromError={
          onOpenSlotEvidence ? handleOpenEvidenceFromCaptureError : undefined
        }
      />
      {vm.reply ? <NativeReplyBanner reply={vm.reply} onCancel={props.onCancelReply} /> : null}
      {vm.pastes.length ? (
        <NativePasteChips
          pastes={vm.pastes}
          disabled={!composerState.composerEditable}
          onRemove={props.onRemovePaste}
          onPasteInline={props.onInlinePaste}
        />
      ) : null}
      <NativeLiveActivityPill
        streaming={composerState.streaming}
        connected={vm.connected}
        work={vm.work}
        activeStepLabel={vm.runProgress?.activeStepLabel ?? null}
        awayFromLatest={props.awayFromLatest}
        onJumpLatest={props.onJumpLatest}
      />
      <NativeQuickSteerBar
        chips={composerState.quickSteerChips}
        onSelect={composerState.handleSelectQuickSteerChip}
        onConfigureQuickAsks={props.hideQuickAsks ? undefined : props.onOpenQuickAsksSettings}
        showConfigureWhenEmpty={
          !props.hideQuickAsks &&
          composerState.composerEditable &&
          vm.connected &&
          !vm.draft.trim() &&
          !voiceDictation.active
        }
      />
      {voiceDictation.showBar ? (
        <NativeVoiceDictationBar
          phase={voiceDictation.phase}
          statusMessage={voiceDictation.statusMessage}
          permissionBlocked={voiceDictation.permissionBlocked}
          downloadProgress={voiceDictation.downloadProgress}
          canDownloadInline={voiceDictation.canDownloadInline}
          elapsedMs={voiceDictation.elapsedMs}
          waveformBars={voiceDictation.waveformBars}
          canStopAndSend={voiceDictation.canStopAndSend}
          onStopToDraft={voiceDictation.stopToDraft}
          onStopAndSend={voiceDictation.stopAndSend}
          onCancel={voiceDictation.cancelDictation}
          onDownloadModel={voiceDictation.downloadVoiceModel}
          onDismiss={voiceDictation.dismissStatus}
          onOpenVoiceSettings={props.onOpenVoiceSettings}
        />
      ) : null}
      <ComposerInputRow
        vm={vm}
        composer={composerState.composer}
        composerEditable={composerState.composerEditable}
        localSlashReady={composerState.localSlashReady}
        transcribingDictation={transcribingDictation}
        voiceDictation={voiceDictation}
        draftInputRef={composerState.draftInputRef}
        attachDisabled={props.attachDisabled}
        captureTriggerAction={props.captureTriggerAction}
        liveCaptureDisabled={props.liveCaptureDisabled}
        liveSlotCapture={liveSlotCapture}
        recentRecipeFrames={props.recentRecipeFrames}
        onOpenAttach={onOpenAttach}
        onTriggerScreenCapture={props.onTriggerScreenCapture}
        onChangeDraft={composerState.handleChangeDraft}
        onSelectDraft={composerState.handleSelectDraft}
        onBlurDraft={composerState.handleBlurDraft}
        onSend={composerState.handleSend}
        onStop={composerState.handleStop}
        onVoiceMicPress={composerState.handleVoiceMicPress}
        onVoiceMicLongPress={composerState.handleVoiceMicLongPress}
      />
    </View>
  );
});
