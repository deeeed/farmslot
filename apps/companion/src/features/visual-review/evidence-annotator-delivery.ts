import { isTerminalRunStatus, Methods, primaryRoleForFlow, type Run } from '@farmslot/protocol';
import { type OperatorMessageInput, operatorMessageInput } from '@farmslot/review-dispatch';

import type { GatewayClient } from '../../lib/gateway-client';
import { VISUAL_REVIEW_MESSAGE_MAX_BYTES, visualReviewMessageBytes } from '../../lib/visual-review';

export type EvidenceDeliveryRun = Pick<Run, 'id' | 'slotId' | 'status'> &
  Partial<Pick<Run, 'flowType' | 'acceptanceRegistration' | 'agentContexts'>>;

export interface EvidenceWorkerSendAvailability {
  canSend: boolean;
  disabledReason: string | null;
}

export interface RetryableOperatorMessage {
  key: string;
  input: OperatorMessageInput;
}

/**
 * Only runs with `acceptanceRegistration` deduplicate retried `terminal.send` requests by
 * `operatorMessageId`. Other runs fall through to raw tmux `sendKeys`, so a lost reply is
 * unconfirmed and must not be blindly retried.
 */
export function isRetrySafeWorkerRun(run: EvidenceDeliveryRun | null | undefined): boolean {
  return Boolean(run?.acceptanceRegistration);
}

function hasUnsupportedNativeOnlyWorker(run: EvidenceDeliveryRun): boolean {
  if (run.acceptanceRegistration) return false;
  const contexts = run.agentContexts;
  if (!contexts?.length) return false;
  const primaryRole = run.flowType ? primaryRoleForFlow(run.flowType) : 'primary';
  const primary =
    contexts.find((context) => context.role === primaryRole) ??
    contexts.find((context) => context.role !== 'review' && context.role !== 'subtask');
  if (!primary) return false;
  // Gateway rejects ordinary terminal input whenever a native binding exists on the context
  // without a tmux target (whether the lease is still held or already closed).
  return Boolean(primary.nativeSession) && !primary.target?.target;
}

/**
 * Reuses the exact same `operatorMessageId` when retrying identical feedback to the same
 * `(runId, slotId)` so gateway admission stays idempotent after a lost reply.
 */
export function resolveRetryableOperatorMessage(
  previous: RetryableOperatorMessage | null,
  params: { runId: string; slotId: string; text: string },
): RetryableOperatorMessage {
  const key = JSON.stringify([params.runId, params.slotId, params.text]);
  if (previous && previous.key === key) return previous;
  return { key, input: operatorMessageInput(params.text) };
}

/**
 * Checks whether an evidence screenshot's originating run can accept a live worker message.
 * Finished, detached, or native-only runs without acceptance registration fall back to Copy
 * or Draft to Co-Pilot.
 */
export function resolveEvidenceWorkerSendAvailability(input: {
  connected: boolean;
  commandsReady: boolean;
  run: EvidenceDeliveryRun | null | undefined;
}): EvidenceWorkerSendAvailability {
  if (!input.connected) {
    return {
      canSend: false,
      disabledReason: 'Gateway is offline. Copy or draft to Co-Pilot instead.',
    };
  }
  if (!input.run) {
    return {
      canSend: false,
      disabledReason: 'Run details are unavailable. Copy or draft to Co-Pilot instead.',
    };
  }
  if (!input.run.slotId) {
    return {
      canSend: false,
      disabledReason: `Run ${input.run.id} is not attached to a slot. Copy or draft to Co-Pilot instead.`,
    };
  }
  if (isTerminalRunStatus(input.run.status)) {
    return {
      canSend: false,
      disabledReason: `Run ${input.run.id} is ${input.run.status}; its worker no longer takes input. Copy or draft to Co-Pilot instead.`,
    };
  }
  if (hasUnsupportedNativeOnlyWorker(input.run)) {
    return {
      canSend: false,
      disabledReason: `Run ${input.run.id} uses a Farmslot Chat worker without terminal steering. Copy or draft to Co-Pilot instead.`,
    };
  }
  if (!input.commandsReady) {
    return {
      canSend: false,
      disabledReason: 'Wait for current run state before sending to the worker.',
    };
  }
  return { canSend: true, disabledReason: null };
}

/**
 * Sends single-line visual annotation feedback to an active run's worker via `terminal.send`.
 */
export async function sendUniversalVisualFeedbackToWorker(params: {
  client: Pick<GatewayClient, 'request'> | null | undefined;
  run: EvidenceDeliveryRun | null | undefined;
  workerMessage: string;
  operatorMessage?: OperatorMessageInput;
  assertCurrent?: () => void;
}): Promise<void> {
  const text = params.workerMessage.trim();
  if (!text) {
    throw new Error('Add a comment or overall note before sending to the worker.');
  }
  const bytes = visualReviewMessageBytes(text);
  if (bytes > VISUAL_REVIEW_MESSAGE_MAX_BYTES) {
    throw new Error(
      `Feedback is ${bytes} bytes; worker messages are limited to ${VISUAL_REVIEW_MESSAGE_MAX_BYTES}. Copy or draft to Co-Pilot instead.`,
    );
  }
  params.assertCurrent?.();
  if (!params.client) {
    throw new Error('Gateway is not connected.');
  }
  const run = params.run;
  if (!run?.slotId) {
    throw new Error('Run is not attached to an active slot.');
  }
  if (isTerminalRunStatus(run.status)) {
    throw new Error(`Run ${run.id} is ${run.status}; its worker no longer takes input.`);
  }
  if (hasUnsupportedNativeOnlyWorker(run)) {
    throw new Error(
      `Run ${run.id} uses a Farmslot Chat worker without terminal steering. Copy or draft to Co-Pilot instead.`,
    );
  }
  await params.client.request(Methods.TERMINAL_SEND, {
    slotId: run.slotId,
    runId: run.id,
    ...(params.operatorMessage ?? operatorMessageInput(text)),
  });
}
