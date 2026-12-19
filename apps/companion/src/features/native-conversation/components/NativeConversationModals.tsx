import { memo } from 'react';

import type { NativeSessionAnalytics } from '@farmslot/protocol';
import type { NativeContextFillMetrics } from '@farmslot/protocol/client-cache';

import type { ArtifactHttpHeaders } from '../../../lib/artifact-url';
import type { ConversationArtifactItem } from '../../../lib/native-artifacts';
import type { UniversalImageTarget } from '../../../lib/universal-visual-feedback';
import type { SlotLiveScreenshotBridge } from '../../slot-workspace/use-slot-live-screenshot';
import {
  ImageAnnotatorModal,
  type ImageAnnotatorModalResult,
} from '../../visual-review/components/ImageAnnotatorModal';
import type { RecentRecipeFrame } from '../live-capture-sources-model';
import type { useNativeConversationController } from '../use-native-conversation-controller';

import { LiveScreenCaptureSheet } from './LiveScreenCaptureSheet';
import { NativeArtifactsSheet } from './NativeArtifactsSheet';
import { NativeAttachmentPickerModal } from './NativeAttachmentBar';
import { NativeContextMeterSheet } from './NativeContextMeterSheet';
import { SavedHistoryModal } from './NativeSavedHistoryModal';

type Screen = ReturnType<typeof useNativeConversationController>;

export interface NativeConversationModalsProps {
  vm: Screen['viewModel'];
  actions: Screen['actions'];
  artifactsOpen: boolean;
  artifacts: readonly ConversationArtifactItem[];
  onCloseArtifacts: () => void;
  onSelectArtifact: (item: ConversationArtifactItem) => void;
  contextMeterOpen: boolean;
  contextFill: NativeContextFillMetrics | null;
  sessionAnalytics?: NativeSessionAnalytics | null;
  onCloseContextMeter: () => void;
  onCompactContext: () => void;
  onNewSessionFromContext?: () => void;
  showComposerModals: boolean;
  attachOpen: boolean;
  onCloseAttach: () => void;
  onCaptureLiveScreen?: () => void;
  captureSheetOpen: boolean;
  liveSlotCapture?: SlotLiveScreenshotBridge;
  recentRecipeFrames: readonly RecentRecipeFrame[];
  artifactAuthHeaders?: ArtifactHttpHeaders;
  onCaptureLiveFromSheet: () => void;
  onSelectRecipeFrameFromSheet: (frame: RecentRecipeFrame) => void;
  onCloseCaptureSheet: () => void;
  onDismissCaptureSheet: () => void;
  effectiveAnnotatorTarget: UniversalImageTarget | null;
  activeLiveCapture: boolean;
  annotatingRecipeFrame: boolean;
  supportsImageAttachments: boolean;
  composerEditable: boolean;
  attachmentSlotsFull: boolean;
  liveCaptureSendDisabledReason: string | null | undefined;
  recipeFrameSendDisabledReason: string | null | undefined;
  onSendLiveCapture: (result: ImageAnnotatorModalResult) => Promise<void> | void;
  onSendRecipeFrameFeedback: (result: ImageAnnotatorModalResult) => Promise<void> | void;
  onApplyVisualFeedback: (result: ImageAnnotatorModalResult) => Promise<void> | void;
  onAddLiveCaptureToDraft: (result: ImageAnnotatorModalResult) => Promise<void> | void;
  onCloseAnnotator: () => void;
}

function isAnyConversationModalOpen(props: NativeConversationModalsProps): boolean {
  return Boolean(
    props.vm.history ||
    props.artifactsOpen ||
    props.contextMeterOpen ||
    props.attachOpen ||
    props.captureSheetOpen ||
    props.effectiveAnnotatorTarget,
  );
}

function areConversationModalsIdleEqual(
  prev: NativeConversationModalsProps,
  next: NativeConversationModalsProps,
): boolean {
  if (isAnyConversationModalOpen(prev) || isAnyConversationModalOpen(next)) return false;
  return (
    prev.showComposerModals === next.showComposerModals &&
    prev.activeLiveCapture === next.activeLiveCapture &&
    prev.annotatingRecipeFrame === next.annotatingRecipeFrame &&
    prev.onApplyVisualFeedback === next.onApplyVisualFeedback &&
    prev.onSendLiveCapture === next.onSendLiveCapture &&
    prev.onSendRecipeFrameFeedback === next.onSendRecipeFrameFeedback
  );
}

/** Hosts all NativeConversationScreen modal overlays with idle streaming skip via React.memo. */
export const NativeConversationModals = memo(function NativeConversationModals(
  props: NativeConversationModalsProps,
) {
  const {
    vm,
    actions,
    artifactsOpen,
    artifacts,
    onCloseArtifacts,
    onSelectArtifact,
    contextMeterOpen,
    contextFill,
    sessionAnalytics,
    onCloseContextMeter,
    onCompactContext,
    onNewSessionFromContext,
    showComposerModals,
    attachOpen,
    onCloseAttach,
    onCaptureLiveScreen,
    captureSheetOpen,
    liveSlotCapture,
    recentRecipeFrames,
    artifactAuthHeaders,
    onCaptureLiveFromSheet,
    onSelectRecipeFrameFromSheet,
    onCloseCaptureSheet,
    onDismissCaptureSheet,
    effectiveAnnotatorTarget,
    activeLiveCapture,
    annotatingRecipeFrame,
    supportsImageAttachments,
    composerEditable,
    attachmentSlotsFull,
    liveCaptureSendDisabledReason,
    recipeFrameSendDisabledReason,
    onSendLiveCapture,
    onSendRecipeFrameFeedback,
    onApplyVisualFeedback,
    onAddLiveCaptureToDraft,
    onCloseAnnotator,
  } = props;
  return (
    <>
      {vm.history ? (
        <SavedHistoryModal
          history={vm.history}
          onDismiss={actions.dismissSaved}
          onReadPage={(after) => void actions.readSaved(after)}
        />
      ) : null}
      {artifactsOpen ? (
        <NativeArtifactsSheet
          visible
          items={artifacts}
          onClose={onCloseArtifacts}
          onSelect={onSelectArtifact}
          onDismiss={(item) => actions.dismissCard(item.cardKey)}
        />
      ) : null}
      {contextMeterOpen ? (
        <NativeContextMeterSheet
          visible
          metrics={contextFill}
          analytics={sessionAnalytics}
          canCompact={vm.canSendInput}
          compactPending={vm.busy}
          onClose={onCloseContextMeter}
          onCompact={onCompactContext}
          onNewSessionHere={onNewSessionFromContext}
        />
      ) : null}
      {showComposerModals ? (
        <>
          <NativeAttachmentPickerModal
            visible={attachOpen}
            capabilities={vm.multimodal}
            existingCount={vm.attachments?.length ?? 0}
            onCaptureLiveScreen={onCaptureLiveScreen}
            onClose={onCloseAttach}
            onAttach={actions.addAttachment}
          />
          <LiveScreenCaptureSheet
            visible={captureSheetOpen}
            hasLiveSlot={Boolean(liveSlotCapture)}
            capturingLive={Boolean(liveSlotCapture?.capturing)}
            recentFrames={recentRecipeFrames}
            artifactAuthHeaders={artifactAuthHeaders}
            onCaptureLive={onCaptureLiveFromSheet}
            onSelectFrame={onSelectRecipeFrameFromSheet}
            onClose={onCloseCaptureSheet}
            onDismiss={onDismissCaptureSheet}
          />
          <ImageAnnotatorModal
            visible={Boolean(effectiveAnnotatorTarget) && !attachOpen && !captureSheetOpen}
            target={effectiveAnnotatorTarget}
            primaryActionLabel={
              activeLiveCapture || annotatingRecipeFrame
                ? supportsImageAttachments
                  ? 'Send'
                  : 'Send notes only'
                : 'Add to draft'
            }
            primaryActionDisabledReason={
              activeLiveCapture
                ? liveCaptureSendDisabledReason
                : annotatingRecipeFrame
                  ? recipeFrameSendDisabledReason
                  : undefined
            }
            onSubmit={
              activeLiveCapture
                ? onSendLiveCapture
                : annotatingRecipeFrame
                  ? onSendRecipeFrameFeedback
                  : onApplyVisualFeedback
            }
            secondaryActionLabel={
              activeLiveCapture && composerEditable && !attachmentSlotsFull
                ? supportsImageAttachments
                  ? 'Add to draft'
                  : 'Add notes to draft'
                : annotatingRecipeFrame && composerEditable
                  ? 'Add to draft'
                  : undefined
            }
            onSecondaryAction={
              activeLiveCapture && composerEditable && !attachmentSlotsFull
                ? onAddLiveCaptureToDraft
                : annotatingRecipeFrame && composerEditable
                  ? onApplyVisualFeedback
                  : undefined
            }
            showCopyAction={Boolean(activeLiveCapture || annotatingRecipeFrame)}
            onClose={onCloseAnnotator}
          />
        </>
      ) : null}
    </>
  );
}, areConversationModalsIdleEqual);
