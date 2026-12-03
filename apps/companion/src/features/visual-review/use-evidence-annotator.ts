import { useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform } from 'react-native';

import type { MediaViewerItem } from '../../components/MediaViewer';
import {
  companionCopilotWorkspaceKey,
  copilotHandoffRoute,
  sanitizeCompanionDraftText,
} from '../../lib/copilot-handoff';
import {
  UNIVERSAL_COPILOT_DRAFT_MAX_LENGTH,
  type UniversalImageTarget,
} from '../../lib/universal-visual-feedback';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { useConnectionStore } from '../../store/connection';

import {
  ImageAnnotatorModal,
  type ImageAnnotatorModalProps,
  type ImageAnnotatorModalResult,
} from './components/ImageAnnotatorModal';
import {
  type EvidenceDeliveryRun,
  isRetrySafeWorkerRun,
  resolveEvidenceWorkerSendAvailability,
  resolveRetryableOperatorMessage,
  type RetryableOperatorMessage,
  sendUniversalVisualFeedbackToWorker,
} from './evidence-annotator-delivery';

export { ImageAnnotatorModal };

export interface UseEvidenceAnnotatorOptions {
  runId?: string | null;
  run?: EvidenceDeliveryRun | null;
  commandsReady: boolean;
  assertCurrent?: () => void;
  closeMediaViewer?: () => void;
}

export function useEvidenceAnnotator({
  runId,
  run,
  commandsReady,
  assertCurrent,
  closeMediaViewer,
}: UseEvidenceAnnotatorOptions) {
  const effectiveRunId = runId ?? run?.id ?? null;
  const router = useRouter();
  const access = useWorkspaceRenderAccess();
  const client = useConnectionStore((s) => s.client);
  const connectionStatus = useConnectionStore((s) => s.status);
  const profileId = useConnectionStore((s) => s.activeProfileId);
  const gatewayUrl = useConnectionStore((s) => s.gatewayUrl);
  const principalId = useConnectionStore((s) => s.principalId);
  const authorityEpoch = useConnectionStore((s) => s.authorityEpoch);
  const [target, setTarget] = useState<UniversalImageTarget | null>(null);
  const pendingTargetRef = useRef<UniversalImageTarget | null>(null);
  const retryMessageRef = useRef<RetryableOperatorMessage | null>(null);
  const unconfirmedSendKeyRef = useRef<string | null>(null);

  useEffect(() => {
    pendingTargetRef.current = null;
    retryMessageRef.current = null;
    unconfirmedSendKeyRef.current = null;
    setTarget(null);
  }, [authorityEpoch, effectiveRunId]);

  const workspaceKey = useMemo(
    () => companionCopilotWorkspaceKey({ profileId, gatewayUrl, principalId, authorityEpoch }),
    [authorityEpoch, gatewayUrl, principalId, profileId],
  );

  const workerAvailability = useMemo(
    () =>
      resolveEvidenceWorkerSendAvailability({
        connected: connectionStatus === 'connected',
        commandsReady,
        run,
      }),
    [commandsReady, connectionStatus, run],
  );

  const openAnnotator = useCallback(
    (nextTarget: UniversalImageTarget) => {
      pendingTargetRef.current = null;
      retryMessageRef.current = null;
      unconfirmedSendKeyRef.current = null;
      setTarget({
        ...nextTarget,
        ...(effectiveRunId && !nextTarget.runId ? { runId: effectiveRunId } : {}),
      });
    },
    [effectiveRunId],
  );

  const onMediaViewerDismiss = useCallback(() => {
    const pending = pendingTargetRef.current;
    if (!pending) return;
    pendingTargetRef.current = null;
    retryMessageRef.current = null;
    unconfirmedSendKeyRef.current = null;
    setTarget(pending);
  }, []);

  const openAnnotatorFromMediaItem = useCallback(
    (item: MediaViewerItem, closeViewerOverride?: () => void) => {
      const closeViewer = closeViewerOverride ?? closeMediaViewer;
      const nextTarget: UniversalImageTarget = {
        uri: item.uri,
        label: item.title,
        artifactPath: item.path ?? item.sharedArtifact?.path,
        runId: item.sharedArtifact?.runId ?? effectiveRunId ?? undefined,
        recipeRunId: item.sharedArtifact?.recipeRunId,
        bundleDigest: item.bundleDigest,
        headers: item.authHeaders,
        sha256: item.sha256,
      };
      if (Platform.OS === 'ios' && closeViewer) {
        // Wait for UIKit's native Modal onDismiss before presenting the annotator modal.
        pendingTargetRef.current = nextTarget;
        closeViewer();
        return;
      }
      closeViewer?.();
      openAnnotator(nextTarget);
    },
    [closeMediaViewer, effectiveRunId, openAnnotator],
  );

  const closeAnnotator = useCallback(() => {
    pendingTargetRef.current = null;
    retryMessageRef.current = null;
    unconfirmedSendKeyRef.current = null;
    setTarget(null);
  }, []);

  const handleSendToWorker = useCallback(
    async (result: ImageAnnotatorModalResult) => {
      const trimmed = result.workerMessage.trim();
      const sendKey = run?.slotId && trimmed ? JSON.stringify([run.id, run.slotId, trimmed]) : null;
      const retrySafe = isRetrySafeWorkerRun(run);
      if (!retrySafe && sendKey && unconfirmedSendKeyRef.current === sendKey) {
        throw new Error(
          'Previous worker send could not be confirmed for this run. Check the worker terminal before resending, edit your feedback, or use Copy.',
        );
      }
      const message =
        run?.slotId && trimmed
          ? resolveRetryableOperatorMessage(retryMessageRef.current, {
              runId: run.id,
              slotId: run.slotId,
              text: trimmed,
            })
          : null;
      if (message) retryMessageRef.current = message;
      try {
        await sendUniversalVisualFeedbackToWorker({
          client,
          run,
          workerMessage: result.workerMessage,
          operatorMessage: message?.input,
          assertCurrent,
        });
      } catch (cause) {
        if (!retrySafe && sendKey) {
          unconfirmedSendKeyRef.current = sendKey;
        }
        throw cause;
      }
      retryMessageRef.current = null;
      unconfirmedSendKeyRef.current = null;
      setTarget(null);
    },
    [assertCurrent, client, run],
  );

  const handleDraftToCopilot = useCallback(
    (result: ImageAnnotatorModalResult) => {
      const sanitizedLength = sanitizeCompanionDraftText(result.markdown).length;
      if (sanitizedLength > UNIVERSAL_COPILOT_DRAFT_MAX_LENGTH) {
        throw new Error(
          `Feedback is ${sanitizedLength} characters (Co-Pilot handoff limit is ${UNIVERSAL_COPILOT_DRAFT_MAX_LENGTH}). Use Copy to keep the full feedback without truncation.`,
        );
      }
      retryMessageRef.current = null;
      setTarget(null);
      router.push(
        copilotHandoffRoute(result.markdown, workspaceKey, UNIVERSAL_COPILOT_DRAFT_MAX_LENGTH),
      );
    },
    [router, workspaceKey],
  );

  const modalProps = useMemo<ImageAnnotatorModalProps>(
    () => ({
      visible: Boolean(target),
      target,
      primaryActionLabel: 'Send to worker',
      primaryActionDisabledReason: workerAvailability.disabledReason,
      onSubmit: handleSendToWorker,
      secondaryActionLabel: access === 'farm' ? 'Draft to Co-Pilot' : undefined,
      onSecondaryAction: access === 'farm' ? handleDraftToCopilot : undefined,
      showCopyAction: true,
      onClose: closeAnnotator,
    }),
    [
      access,
      closeAnnotator,
      handleDraftToCopilot,
      handleSendToWorker,
      target,
      workerAvailability.disabledReason,
    ],
  );

  const mediaViewerActions = useCallback(
    (closeViewer?: () => void) => ({
      onDismiss: onMediaViewerDismiss,
      onAnnotate: (item: MediaViewerItem) => openAnnotatorFromMediaItem(item, closeViewer),
    }),
    [onMediaViewerDismiss, openAnnotatorFromMediaItem],
  );

  return {
    target,
    openAnnotator,
    openAnnotatorFromMediaItem,
    onMediaViewerDismiss,
    mediaViewerActions,
    closeAnnotator,
    modalProps,
  };
}
