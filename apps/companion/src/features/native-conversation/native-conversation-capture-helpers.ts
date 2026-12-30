import { useCallback } from 'react';

import { NATIVE_ATTACHMENT_MAX_COUNT } from '@farmslot/protocol';

import type { ArtifactHttpHeaders } from '../../lib/artifact-url';
import type { CompanionDraftAttachment } from '../../lib/native-attachments';
import {
  toAttachmentPayloadFromLiveCapture,
  toUniversalTargetFromLiveCapture,
} from '../../lib/slot-live-screenshot';
import {
  appendVisualFeedbackToDraft,
  resolveAttachmentImageUri,
  type UniversalImageTarget,
} from '../../lib/universal-visual-feedback';
import type { SlotLiveScreenshotBridge } from '../slot-workspace/use-slot-live-screenshot';
import type { ImageAnnotatorModalResult } from '../visual-review/components/ImageAnnotatorModal';

import {
  type RecentRecipeFrame,
  toUniversalTargetFromRecipeFrame,
} from './live-capture-sources-model';
import { loadRecipeFrameAttachment } from './recipe-frame-attachment';
import type { useNativeConversationController } from './use-native-conversation-controller';

type Controller = ReturnType<typeof useNativeConversationController>;
export type LiveCaptureItem = NonNullable<SlotLiveScreenshotBridge['capture']>;

export function resolveAnnotatorTargets(params: {
  annotatingAttachmentId: string | null;
  attachments: readonly CompanionDraftAttachment[] | undefined;
  annotatingRecipeFrame: RecentRecipeFrame | null;
  liveSlotCapture?: SlotLiveScreenshotBridge;
  artifactAuthHeaders?: ArtifactHttpHeaders;
}): {
  activeLiveCapture: LiveCaptureItem | null;
  effectiveAnnotatorTarget: UniversalImageTarget | null;
} {
  const {
    annotatingAttachmentId,
    attachments,
    annotatingRecipeFrame,
    liveSlotCapture,
    artifactAuthHeaders,
  } = params;

  const annotatingAttachment = annotatingAttachmentId
    ? (attachments?.find((item) => item.attachmentId === annotatingAttachmentId) ?? null)
    : null;
  const attachmentUri = annotatingAttachment
    ? resolveAttachmentImageUri(annotatingAttachment)
    : null;
  const annotatorTarget: UniversalImageTarget | null =
    annotatingAttachment && attachmentUri
      ? { uri: attachmentUri, label: annotatingAttachment.filename }
      : null;

  const recipeFrameTarget: UniversalImageTarget | null =
    !annotatingAttachment && annotatingRecipeFrame
      ? toUniversalTargetFromRecipeFrame(annotatingRecipeFrame, artifactAuthHeaders)
      : null;

  const activeLiveCapture: LiveCaptureItem | null =
    annotatingAttachment || annotatingRecipeFrame ? null : (liveSlotCapture?.capture ?? null);

  const effectiveAnnotatorTarget: UniversalImageTarget | null =
    annotatorTarget ??
    recipeFrameTarget ??
    (activeLiveCapture ? toUniversalTargetFromLiveCapture(activeLiveCapture) : null);

  return { activeLiveCapture, effectiveAnnotatorTarget };
}

export function resolveCaptureSendDisabledReasons(params: {
  annotatingRecipeFrame: RecentRecipeFrame | null;
  activeLiveCapture: LiveCaptureItem | null;
  attachmentSlotsFull: boolean;
  hasUploadingAttachments: boolean;
  writable: boolean;
  canSendInput: boolean;
  busy: boolean;
}): {
  recipeFrameSendDisabledReason: string | null;
  liveCaptureSendDisabledReason: string | null;
} {
  const {
    annotatingRecipeFrame,
    activeLiveCapture,
    attachmentSlotsFull,
    hasUploadingAttachments,
    writable,
    canSendInput,
    busy,
  } = params;

  let recipeFrameSendDisabledReason: string | null = null;
  if (annotatingRecipeFrame) {
    if (!writable || !canSendInput) {
      recipeFrameSendDisabledReason =
        'Session cannot accept messages right now. Use Add to draft or Copy instead.';
    } else if (busy) {
      recipeFrameSendDisabledReason = 'Wait for the current send to finish, or use Add to draft.';
    }
  }

  let liveCaptureSendDisabledReason: string | null = null;
  if (activeLiveCapture) {
    if (attachmentSlotsFull) {
      liveCaptureSendDisabledReason = `Attachment limit (${NATIVE_ATTACHMENT_MAX_COUNT}) reached. Remove a draft attachment or use Copy.`;
    } else if (!writable || !canSendInput) {
      liveCaptureSendDisabledReason =
        'Session cannot accept messages right now. Use Add to draft or Copy instead.';
    } else if (busy) {
      liveCaptureSendDisabledReason = 'Wait for the current send to finish, or use Add to draft.';
    } else if (hasUploadingAttachments) {
      liveCaptureSendDisabledReason =
        'Wait for attachments to finish uploading, or use Add to draft.';
    }
  }

  return { recipeFrameSendDisabledReason, liveCaptureSendDisabledReason };
}

export function useRecipeFrameFeedbackHandlers(params: {
  draft: string;
  actions: Controller['actions'];
  annotatingRecipeFrame: RecentRecipeFrame | null;
  artifactAuthHeaders?: ArtifactHttpHeaders;
  supportsImageAttachments: boolean;
  attachmentSlotsFull: boolean;
  slashNotice: string;
  setSlashNotice: (notice: string) => void;
  clearAnnotating: () => void;
  clearAnnotatingRecipeFrame: () => void;
}) {
  const {
    draft,
    actions,
    annotatingRecipeFrame,
    artifactAuthHeaders,
    supportsImageAttachments,
    attachmentSlotsFull,
    slashNotice,
    setSlashNotice,
    clearAnnotating,
    clearAnnotatingRecipeFrame,
  } = params;

  const handleApplyVisualFeedback = useCallback(
    async (result: ImageAnnotatorModalResult) => {
      if (slashNotice) setSlashNotice('');
      actions.setDraft(appendVisualFeedbackToDraft(draft, result.markdown));
      clearAnnotating();
      await actions.saveVoiceText();
      return true;
    },
    [actions, clearAnnotating, draft, setSlashNotice, slashNotice],
  );

  const handleSendRecipeFrameFeedback = useCallback(
    async (result: ImageAnnotatorModalResult) => {
      const frame = annotatingRecipeFrame;
      if (slashNotice) setSlashNotice('');
      let attachWarning = '';
      if (frame && supportsImageAttachments && !attachmentSlotsFull) {
        const loaded = await loadRecipeFrameAttachment(frame, artifactAuthHeaders);
        if (loaded.ok) {
          actions.addAttachment(loaded.payload, { deferUpload: true });
        } else {
          attachWarning = `Sent annotated coordinates (could not attach frame image: ${loaded.reason}).`;
        }
      }
      const nextDraft = appendVisualFeedbackToDraft(draft, result.markdown);
      clearAnnotatingRecipeFrame();
      const sent = await actions.send(undefined, nextDraft);
      if (attachWarning) setSlashNotice(attachWarning);
      return sent;
    },
    [
      actions,
      annotatingRecipeFrame,
      artifactAuthHeaders,
      attachmentSlotsFull,
      clearAnnotatingRecipeFrame,
      draft,
      setSlashNotice,
      slashNotice,
      supportsImageAttachments,
    ],
  );

  return { handleApplyVisualFeedback, handleSendRecipeFrameFeedback };
}

export function useLiveCaptureAnnotatorHandlers(params: {
  draft: string;
  actions: Controller['actions'];
  activeLiveCapture: LiveCaptureItem | null;
  attachmentSlotsFull: boolean;
  canAttachLiveCaptureImage: boolean;
  liveSlotCapture?: SlotLiveScreenshotBridge;
  slashNotice: string;
  setSlashNotice: (notice: string) => void;
}) {
  const {
    draft,
    actions,
    activeLiveCapture,
    attachmentSlotsFull,
    canAttachLiveCaptureImage,
    liveSlotCapture,
    slashNotice,
    setSlashNotice,
  } = params;

  const handleAddLiveCaptureToDraft = useCallback(
    async (result: ImageAnnotatorModalResult) => {
      if (!activeLiveCapture || !liveSlotCapture) return false;
      if (attachmentSlotsFull) {
        throw new Error(
          `Attachment limit (${NATIVE_ATTACHMENT_MAX_COUNT}) reached. Remove a draft attachment or use Copy.`,
        );
      }
      if (slashNotice) setSlashNotice('');
      if (canAttachLiveCaptureImage) {
        actions.addAttachment(toAttachmentPayloadFromLiveCapture(activeLiveCapture));
        liveSlotCapture.consumeCapture();
      } else {
        // Explicit text-only model flow ("Add notes to draft").
        liveSlotCapture.cancelCapture();
      }
      actions.setDraft(appendVisualFeedbackToDraft(draft, result.markdown));
      await actions.saveVoiceText();
      return true;
    },
    [
      actions,
      activeLiveCapture,
      attachmentSlotsFull,
      canAttachLiveCaptureImage,
      draft,
      liveSlotCapture,
      setSlashNotice,
      slashNotice,
    ],
  );

  const handleSendLiveCapture = useCallback(
    async (result: ImageAnnotatorModalResult) => {
      if (!activeLiveCapture || !liveSlotCapture) return false;
      if (attachmentSlotsFull) {
        throw new Error(
          `Attachment limit (${NATIVE_ATTACHMENT_MAX_COUNT}) reached. Remove a draft attachment or use Copy.`,
        );
      }
      if (slashNotice) setSlashNotice('');
      if (canAttachLiveCaptureImage) {
        actions.addAttachment(toAttachmentPayloadFromLiveCapture(activeLiveCapture), {
          deferUpload: true,
        });
        liveSlotCapture.consumeCapture();
      } else {
        // Explicit text-only model flow ("Send notes only").
        liveSlotCapture.cancelCapture();
      }
      const nextDraft = appendVisualFeedbackToDraft(draft, result.markdown);
      return actions.send(undefined, nextDraft);
    },
    [
      actions,
      activeLiveCapture,
      attachmentSlotsFull,
      canAttachLiveCaptureImage,
      draft,
      liveSlotCapture,
      setSlashNotice,
      slashNotice,
    ],
  );

  return { handleAddLiveCaptureToDraft, handleSendLiveCapture };
}
