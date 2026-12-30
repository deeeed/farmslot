import { useCallback, useEffect, useMemo, useRef } from 'react';

import {
  Methods,
  type NativeSessionSendParams,
  type NativeSessionSendResult,
  type NativeSessionTargetParams,
  type Run,
} from '@farmslot/protocol';
import {
  nativeWorkerTargetLive,
  nativeWorkerTargets,
  type NativeWorkerViewTarget,
} from '@farmslot/review-dispatch';

import {
  createCompanionDraftAttachment,
  uploadCompanionAttachment,
} from '../../lib/native-attachments';
import { toUniversalTargetFromLiveCapture } from '../../lib/slot-live-screenshot';
import { useConnectionStore } from '../../store/connection';
import { resolveActiveLiveCaptureSlotId } from '../native-conversation/live-capture-sources-model';
import { voiceReceiptOutcome } from '../native-conversation/voice-send-outcome';
import { useSlotLiveScreenshot } from '../slot-workspace/use-slot-live-screenshot';
import { deliverThen } from '../visual-review/annotator-delivery';
import type { ImageAnnotatorModalResult } from '../visual-review/components/ImageAnnotatorModal';
import { resolveEvidenceWorkerSendAvailability } from '../visual-review/evidence-annotator-delivery';
import { useEvidenceAnnotator } from '../visual-review/use-evidence-annotator';

function selectLiveNativeWorkerTarget(run: Run | null | undefined): NativeWorkerViewTarget | null {
  if (!run?.agentContexts?.length) return null;
  const targets = nativeWorkerTargets(run.agentContexts);
  const liveTargets = targets.filter(nativeWorkerTargetLive);
  if (liveTargets.length === 0) return null;
  const roleByContextId = new Map(run.agentContexts.map((ctx) => [ctx.id, ctx.role] as const));
  return (
    liveTargets.find((target) => roleByContextId.get(target.contextId) === 'primary') ??
    liveTargets[0] ??
    null
  );
}

export function useRunLiveCaptureAnnotator({
  run,
  connected,
  commandsReady,
}: {
  run: Run | null | undefined;
  connected: boolean;
  commandsReady: boolean;
}) {
  const client = useConnectionStore((s) => s.client);
  const activeSlotId = useMemo(() => resolveActiveLiveCaptureSlotId({ run }), [run]);
  const liveNativeTarget = useMemo(() => selectLiveNativeWorkerTarget(run), [run]);
  const tmuxAvailable = useMemo(
    () =>
      resolveEvidenceWorkerSendAvailability({ connected: true, commandsReady: true, run }).canSend,
    [run],
  );
  const hasSteeringChannel = Boolean(liveNativeTarget || tmuxAvailable);

  // Keep `enabled` independent of transient `connected` flickers so brief reconnects never
  // wipe an open capture or in-progress annotations.
  const { capture, capturing, unavailableReason, captureNow, dismissError, cancelCapture } =
    useSlotLiveScreenshot({
      slotId: activeSlotId,
      runId: run?.id ?? null,
      enabled: Boolean(activeSlotId && hasSteeringChannel),
    });

  const {
    target: annotatorTarget,
    openAnnotator,
    closeAnnotator,
    modalProps: baseModalProps,
  } = useEvidenceAnnotator({
    runId: run?.id ?? null,
    run,
    commandsReady,
  });

  const openedCaptureKeyRef = useRef<string | null>(null);
  const openedCaptureUriRef = useRef<string | null>(null);
  const annotatorTargetUri = annotatorTarget?.uri ?? null;

  useEffect(() => {
    if (!capture) {
      const previousUri = openedCaptureUriRef.current;
      openedCaptureKeyRef.current = null;
      openedCaptureUriRef.current = null;
      if (previousUri && annotatorTargetUri === previousUri) {
        closeAnnotator();
      }
      return;
    }
    const key = `${capture.capturedAt}|${capture.uri}`;
    if (openedCaptureKeyRef.current === key) return;
    openedCaptureKeyRef.current = key;
    openedCaptureUriRef.current = capture.uri;
    openAnnotator(toUniversalTargetFromLiveCapture(capture));
  }, [annotatorTargetUri, capture, closeAnnotator, openAnnotator]);

  const sendToNativeWorker = useCallback(
    async (result: ImageAnnotatorModalResult) => {
      if (!connected || !client) {
        throw new Error('Gateway is offline. Copy or draft to Co-Pilot instead.');
      }
      if (!run || !liveNativeTarget) {
        throw new Error('Active Farmslot Chat agent session is no longer available.');
      }
      const target: NativeSessionTargetParams = {
        sessionId: liveNativeTarget.binding.sessionId,
        executionNodeId: liveNativeTarget.binding.executionNodeId,
        worker: {
          runId: run.id,
          contextId: liveNativeTarget.contextId,
          generation: liveNativeTarget.binding.generation ?? '',
          leaseId: liveNativeTarget.binding.leaseId,
        },
      };

      let attachmentIds: Array<{ attachmentId: string }> | undefined;
      if (capture) {
        const draftAttachment = createCompanionDraftAttachment({
          filename: capture.filename,
          mimeType: capture.mimeType,
          base64: capture.base64,
          previewUri: capture.cacheFileUri,
          existingCount: 0,
          capabilities: { supported: true, kinds: ['image'] },
        });
        if (draftAttachment.error) {
          throw new Error(draftAttachment.error);
        }
        if (draftAttachment.attachment) {
          const uploaded = await uploadCompanionAttachment(
            client,
            target,
            draftAttachment.attachment,
          );
          attachmentIds = [{ attachmentId: uploaded.attachmentId }];
        }
      }

      const sendParams: NativeSessionSendParams = {
        ...target,
        commandId: `mobile-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        text: result.markdown,
        ...(attachmentIds ? { attachments: attachmentIds } : {}),
      };
      const receipt = await client.request<NativeSessionSendResult>(
        Methods.NATIVE_SESSION_SEND,
        sendParams,
        30_000,
      );
      closeAnnotator();
      cancelCapture();
      return voiceReceiptOutcome(receipt).status === 'sent';
    },
    [cancelCapture, capture, client, closeAnnotator, connected, liveNativeTarget, run],
  );

  const modalProps = useMemo(() => {
    if (!capture) return baseModalProps;
    const baseSubmit = baseModalProps.onSubmit;
    const baseSecondary = baseModalProps.onSecondaryAction;
    const nativeDisabledReason = !connected
      ? 'Gateway is offline. Copy or draft to Co-Pilot instead.'
      : !commandsReady
        ? 'Wait for current run state before sending to the agent.'
        : null;

    return {
      ...baseModalProps,
      primaryActionLabel: liveNativeTarget ? 'Send to Agent' : 'Send notes to worker',
      primaryActionDisabledReason: liveNativeTarget
        ? nativeDisabledReason
        : baseModalProps.primaryActionDisabledReason,
      onClose: () => {
        baseModalProps.onClose();
        cancelCapture();
      },
      onSubmit: liveNativeTarget
        ? sendToNativeWorker
        : baseSubmit
          ? deliverThen(baseSubmit, cancelCapture)
          : undefined,
      onSecondaryAction: baseSecondary ? deliverThen(baseSecondary, cancelCapture) : undefined,
    };
  }, [
    baseModalProps,
    cancelCapture,
    capture,
    commandsReady,
    connected,
    liveNativeTarget,
    sendToNativeWorker,
  ]);

  return {
    canCapture: Boolean(activeSlotId && hasSteeringChannel),
    capturing,
    unavailableReason,
    captureNow,
    dismissError,
    modalProps,
  };
}
