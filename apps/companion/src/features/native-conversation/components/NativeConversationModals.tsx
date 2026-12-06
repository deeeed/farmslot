import { Modal, Pressable, ScrollView, Text, View } from 'react-native';

import { type NativeContextFillMetrics, nativeTimeline } from '@farmslot/protocol/client-cache';

import type { ArtifactHttpHeaders } from '../../../lib/artifact-url';
import type { ConversationArtifactItem } from '../../../lib/native-artifacts';
import type { UniversalImageTarget } from '../../../lib/universal-visual-feedback';
import type { SlotLiveScreenshotBridge } from '../../slot-workspace/use-slot-live-screenshot';
import {
  ImageAnnotatorModal,
  type ImageAnnotatorModalResult,
} from '../../visual-review/components/ImageAnnotatorModal';
import type { RecentRecipeFrame } from '../live-capture-sources-model';
import { nativeStyles as styles } from '../styles/native-conversation.styles';
import type { useNativeConversationController } from '../use-native-conversation-controller';

import { LiveScreenCaptureSheet } from './LiveScreenCaptureSheet';
import { NativeArtifactsSheet } from './NativeArtifactsSheet';
import { NativeAttachmentPickerModal } from './NativeAttachmentBar';
import { NativeContextMeterSheet } from './NativeContextMeterSheet';

type Screen = ReturnType<typeof useNativeConversationController>;

export interface NativeConversationModalsProps {
  vm: Screen['viewModel'];
  actions: Screen['actions'];
  artifactsOpen: boolean;
  artifacts: ConversationArtifactItem[];
  onCloseArtifacts: () => void;
  onSelectArtifact: (item: ConversationArtifactItem) => void;
  contextMeterOpen: boolean;
  contextFill: NativeContextFillMetrics | null;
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

/** Hosts all NativeConversationScreen modal overlays with conditional closed-modal mounting. */
export function NativeConversationModals({
  vm,
  actions,
  artifactsOpen,
  artifacts,
  onCloseArtifacts,
  onSelectArtifact,
  contextMeterOpen,
  contextFill,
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
}: NativeConversationModalsProps) {
  return (
    <>
      {vm.history ? (
        <Modal transparent visible animationType="none" onRequestClose={actions.dismissSaved}>
          <View style={styles.historyShade}>
            <View style={styles.historyDialog}>
              <Pressable
                testID="companion-native-history-close"
                accessibilityRole="button"
                style={styles.button}
                onPress={actions.dismissSaved}
              >
                <Text style={styles.buttonText}>Close saved output</Text>
              </Pressable>
              <Text style={styles.muted}>
                {vm.history.loading
                  ? 'Reading saved page…'
                  : vm.history.error || 'Saved output, read-only'}
              </Text>
              <ScrollView>
                {vm.history.page
                  ? nativeTimeline(vm.history.page.events).map((entry) => (
                      <View key={entry.key} style={styles.card}>
                        <Text style={styles.muted}>{entry.kind}</Text>
                        <Text style={styles.text}>{entry.text}</Text>
                      </View>
                    ))
                  : null}
              </ScrollView>
              {vm.history.page?.hasMore ? (
                <Pressable
                  accessibilityRole="button"
                  style={styles.button}
                  onPress={() => void actions.readSaved(vm.history?.page?.cursor)}
                >
                  <Text style={styles.buttonText}>Next saved page</Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        </Modal>
      ) : null}
      {artifactsOpen ? (
        <NativeArtifactsSheet
          visible
          items={artifacts}
          onClose={onCloseArtifacts}
          onSelect={onSelectArtifact}
        />
      ) : null}
      {contextMeterOpen && contextFill ? (
        <NativeContextMeterSheet
          visible
          metrics={contextFill}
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
}
