import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform } from 'react-native';

import { NATIVE_ATTACHMENT_MAX_COUNT } from '@farmslot/protocol';

import type { ArtifactHttpHeaders } from '../../lib/artifact-url';
import type { UniversalImageTarget } from '../../lib/universal-visual-feedback';
import type { SlotLiveScreenshotBridge } from '../slot-workspace/use-slot-live-screenshot';
import type { ImageAnnotatorModalResult } from '../visual-review/components/ImageAnnotatorModal';

import {
  type CaptureTriggerAction,
  decideCaptureTriggerAction,
  type RecentRecipeFrame,
} from './live-capture-sources-model';
import {
  type LiveCaptureItem,
  resolveAnnotatorTargets,
  resolveCaptureSendDisabledReasons,
  useLiveCaptureAnnotatorHandlers,
  useRecipeFrameFeedbackHandlers,
} from './native-conversation-capture-helpers';
import type { useNativeConversationController } from './use-native-conversation-controller';

type Controller = ReturnType<typeof useNativeConversationController>;

export interface UseNativeConversationCaptureOptions {
  vm: Controller['viewModel'];
  actions: Controller['actions'];
  cardSessionScope: string;
  liveSlotCapture?: SlotLiveScreenshotBridge;
  recentRecipeFrames: readonly RecentRecipeFrame[];
  artifactAuthHeaders?: ArtifactHttpHeaders;
  hasUploadingAttachments: boolean;
  slashNotice: string;
  setSlashNotice: (notice: string) => void;
}

export interface NativeConversationCaptureModel {
  attachOpen: boolean;
  captureSheetOpen: boolean;
  attachModalOpen: boolean;
  captureTriggerAction: CaptureTriggerAction;
  supportsImageAttachments: boolean;
  attachmentSlotsFull: boolean;
  activeLiveCapture: LiveCaptureItem | null;
  annotatingRecipeFrame: RecentRecipeFrame | null;
  effectiveAnnotatorTarget: UniversalImageTarget | null;
  recipeFrameSendDisabledReason: string | null;
  liveCaptureSendDisabledReason: string | null;
  openAttach: () => void;
  closeAttach: () => void;
  annotateAttachment: (attachmentId: string) => void;
  handleTriggerScreenCapture: () => void;
  handleCaptureLiveFromSheet: () => void;
  handleSelectRecipeFrameFromSheet: (frame: RecentRecipeFrame) => void;
  handleCloseCaptureSheet: () => void;
  handleCaptureSheetDismiss: () => void;
  handleApplyVisualFeedback: (result: ImageAnnotatorModalResult) => void;
  handleSendRecipeFrameFeedback: (result: ImageAnnotatorModalResult) => Promise<void>;
  handleAddLiveCaptureToDraft: (result: ImageAnnotatorModalResult) => void;
  handleSendLiveCapture: (result: ImageAnnotatorModalResult) => Promise<void>;
  handleCloseAnnotator: () => void;
}

function useCaptureSheetControls(params: {
  cardSessionScope: string;
  captureTriggerAction: CaptureTriggerAction;
  liveSlotCapture?: SlotLiveScreenshotBridge;
  setAnnotatingRecipeFrame: (frame: RecentRecipeFrame | null) => void;
}) {
  const { cardSessionScope, captureTriggerAction, liveSlotCapture, setAnnotatingRecipeFrame } =
    params;
  const [attachOpen, setAttachOpen] = useState(false);
  const [captureSheetOpen, setCaptureSheetOpen] = useState(false);
  const pendingCaptureActionRef = useRef<
    { kind: 'live' } | { kind: 'frame'; frame: RecentRecipeFrame } | null
  >(null);

  useEffect(() => {
    setCaptureSheetOpen(false);
    pendingCaptureActionRef.current = null;
  }, [cardSessionScope]);

  const openAttach = useCallback(() => setAttachOpen(true), []);
  const closeAttach = useCallback(() => setAttachOpen(false), []);
  const handleTriggerScreenCapture = useCallback(() => {
    if (captureTriggerAction === 'live-direct') void liveSlotCapture?.captureNow();
    else if (captureTriggerAction === 'picker-sheet') setCaptureSheetOpen(true);
  }, [captureTriggerAction, liveSlotCapture]);

  const handleCaptureLiveFromSheet = useCallback(() => {
    setCaptureSheetOpen(false);
    if (Platform.OS === 'ios') pendingCaptureActionRef.current = { kind: 'live' };
    else void liveSlotCapture?.captureNow();
  }, [liveSlotCapture]);

  const handleSelectRecipeFrameFromSheet = useCallback(
    (frame: RecentRecipeFrame) => {
      setCaptureSheetOpen(false);
      if (Platform.OS === 'ios') pendingCaptureActionRef.current = { kind: 'frame', frame };
      else setAnnotatingRecipeFrame(frame);
    },
    [setAnnotatingRecipeFrame],
  );

  const handleCloseCaptureSheet = useCallback(() => {
    pendingCaptureActionRef.current = null;
    setCaptureSheetOpen(false);
  }, []);

  const handleCaptureSheetDismiss = useCallback(() => {
    const pending = pendingCaptureActionRef.current;
    if (!pending) return;
    pendingCaptureActionRef.current = null;
    if (pending.kind === 'live') void liveSlotCapture?.captureNow();
    else setAnnotatingRecipeFrame(pending.frame);
  }, [liveSlotCapture, setAnnotatingRecipeFrame]);

  return {
    attachOpen,
    captureSheetOpen,
    openAttach,
    closeAttach,
    handleTriggerScreenCapture,
    handleCaptureLiveFromSheet,
    handleSelectRecipeFrameFromSheet,
    handleCloseCaptureSheet,
    handleCaptureSheetDismiss,
  };
}

function useAnnotatorSelection(params: {
  cardSessionScope: string;
  attachments: Controller['viewModel']['attachments'];
  liveSlotCapture?: SlotLiveScreenshotBridge;
  artifactAuthHeaders?: ArtifactHttpHeaders;
}) {
  const { cardSessionScope, attachments, liveSlotCapture, artifactAuthHeaders } = params;
  const [annotatingAttachmentId, setAnnotatingAttachmentId] = useState<string | null>(null);
  const [annotatingRecipeFrame, setAnnotatingRecipeFrame] = useState<RecentRecipeFrame | null>(
    null,
  );

  useEffect(() => {
    setAnnotatingAttachmentId(null);
    setAnnotatingRecipeFrame(null);
  }, [cardSessionScope]);

  const targets = useMemo(
    () =>
      resolveAnnotatorTargets({
        annotatingAttachmentId,
        attachments,
        annotatingRecipeFrame,
        liveSlotCapture,
        artifactAuthHeaders,
      }),
    [
      annotatingAttachmentId,
      annotatingRecipeFrame,
      artifactAuthHeaders,
      attachments,
      liveSlotCapture,
    ],
  );

  const clearAnnotating = useCallback(() => {
    setAnnotatingAttachmentId(null);
    setAnnotatingRecipeFrame(null);
  }, []);
  const clearAnnotatingRecipeFrame = useCallback(() => setAnnotatingRecipeFrame(null), []);
  const annotateAttachment = useCallback((id: string) => setAnnotatingAttachmentId(id), []);
  const handleCloseAnnotator = useCallback(() => {
    if (annotatingAttachmentId) setAnnotatingAttachmentId(null);
    else if (annotatingRecipeFrame) setAnnotatingRecipeFrame(null);
    else liveSlotCapture?.cancelCapture();
  }, [annotatingAttachmentId, annotatingRecipeFrame, liveSlotCapture]);

  return {
    annotatingRecipeFrame,
    setAnnotatingRecipeFrame,
    ...targets,
    clearAnnotating,
    clearAnnotatingRecipeFrame,
    annotateAttachment,
    handleCloseAnnotator,
  };
}

/**
 * Owns attachment picker modal visibility, live slot screen capture sheet flow,
 * recipe frame selection, and visual annotator submission handlers.
 */
export function useNativeConversationCapture(
  options: UseNativeConversationCaptureOptions,
): NativeConversationCaptureModel {
  const { vm, actions, cardSessionScope, liveSlotCapture, recentRecipeFrames } = options;

  const captureTriggerAction = useMemo(
    () =>
      decideCaptureTriggerAction({
        hasLiveSlot: Boolean(liveSlotCapture),
        recentFrames: recentRecipeFrames,
      }),
    [liveSlotCapture, recentRecipeFrames],
  );

  const selection = useAnnotatorSelection({
    cardSessionScope,
    attachments: vm.attachments,
    liveSlotCapture,
    artifactAuthHeaders: options.artifactAuthHeaders,
  });

  const sheets = useCaptureSheetControls({
    cardSessionScope,
    captureTriggerAction,
    liveSlotCapture,
    setAnnotatingRecipeFrame: selection.setAnnotatingRecipeFrame,
  });

  const supportsImageAttachments = Boolean(
    vm.multimodal?.supported && vm.multimodal.kinds.includes('image'),
  );
  const attachmentSlotsFull =
    supportsImageAttachments && (vm.attachments?.length ?? 0) >= NATIVE_ATTACHMENT_MAX_COUNT;
  const canAttachLiveCaptureImage = supportsImageAttachments && !attachmentSlotsFull;

  const disabledReasons = useMemo(
    () =>
      resolveCaptureSendDisabledReasons({
        annotatingRecipeFrame: selection.annotatingRecipeFrame,
        activeLiveCapture: selection.activeLiveCapture,
        attachmentSlotsFull,
        hasUploadingAttachments: options.hasUploadingAttachments,
        writable: vm.writable,
        canSendInput: vm.canSendInput,
        busy: vm.busy,
        pending: Boolean(vm.pending),
      }),
    [
      selection.activeLiveCapture,
      selection.annotatingRecipeFrame,
      attachmentSlotsFull,
      options.hasUploadingAttachments,
      vm.busy,
      vm.canSendInput,
      vm.pending,
      vm.writable,
    ],
  );

  const recipeHandlers = useRecipeFrameFeedbackHandlers({
    draft: vm.draft,
    actions,
    annotatingRecipeFrame: selection.annotatingRecipeFrame,
    artifactAuthHeaders: options.artifactAuthHeaders,
    supportsImageAttachments,
    attachmentSlotsFull,
    slashNotice: options.slashNotice,
    setSlashNotice: options.setSlashNotice,
    clearAnnotating: selection.clearAnnotating,
    clearAnnotatingRecipeFrame: selection.clearAnnotatingRecipeFrame,
  });

  const liveHandlers = useLiveCaptureAnnotatorHandlers({
    draft: vm.draft,
    actions,
    activeLiveCapture: selection.activeLiveCapture,
    attachmentSlotsFull,
    canAttachLiveCaptureImage,
    liveSlotCapture,
    slashNotice: options.slashNotice,
    setSlashNotice: options.setSlashNotice,
  });

  return {
    ...sheets,
    attachModalOpen:
      sheets.attachOpen || sheets.captureSheetOpen || Boolean(selection.effectiveAnnotatorTarget),
    captureTriggerAction,
    supportsImageAttachments,
    attachmentSlotsFull,
    activeLiveCapture: selection.activeLiveCapture,
    annotatingRecipeFrame: selection.annotatingRecipeFrame,
    effectiveAnnotatorTarget: selection.effectiveAnnotatorTarget,
    ...disabledReasons,
    annotateAttachment: selection.annotateAttachment,
    ...recipeHandlers,
    ...liveHandlers,
    handleCloseAnnotator: selection.handleCloseAnnotator,
  };
}
