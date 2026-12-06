import {
  formatChoiceCardReply,
  formatConfirmCardReply,
  formatDispatchCardReply,
  formatReviewGateCardReply,
  type InteractiveCardReceipt,
  type InteractiveChoiceCard,
  type InteractiveConfirmCard,
  type InteractiveDispatchCard,
  type InteractiveReviewGateAction,
  type InteractiveReviewGateCard,
  type NativeInteractiveCard,
  resolveConfirmCardLabels,
  summarizeChoiceAnswers,
  summarizeDispatchSelection,
} from '@farmslot/protocol';

import { resolveChoiceAnswers } from './native-interactive-card-choice-model.js';
import {
  buildDispatchSelection,
  evaluateDispatchCardRunCreate,
} from './native-interactive-card-dispatch-model.js';
import { currentCardIdentity } from './native-interactive-card-lifecycle.js';
import type {
  NativeInteractiveCardDispatchDetail,
  NativeInteractiveCardHost,
  NativeInteractiveCardSubmitDetail,
} from './native-interactive-card-types.js';

function isSubmitLocked(host: NativeInteractiveCardHost, card: NativeInteractiveCard): boolean {
  if (card.kind !== 'visual') return host.locked;
  return (
    host.disabled ||
    host.submitting ||
    host.dispatching ||
    host.phase === 'dismissed' ||
    host.phase === 'queued'
  );
}

export async function emitCardSubmit(
  host: NativeInteractiveCardHost,
  detail: NativeInteractiveCardSubmitDetail,
): Promise<boolean> {
  if (isSubmitLocked(host, detail.card)) return false;
  const originIdentity = currentCardIdentity(host);
  host.submitting = true;
  host.error = '';
  try {
    let nextReceipt: InteractiveCardReceipt = { phase: 'submitted', summary: detail.summary };
    if (host.onSubmitReply) {
      const outcome = await host.onSubmitReply(detail);
      if (currentCardIdentity(host) !== originIdentity) return false;
      if (outcome === false || (typeof outcome === 'object' && outcome.status === 'failed')) {
        host.error = 'Could not send selection. Check session status and retry.';
        return false;
      }
      if (typeof outcome === 'object' && outcome.status === 'queued') {
        nextReceipt = {
          phase: 'queued',
          commandId: outcome.commandId,
          summary: detail.summary,
        };
      }
    }
    if (currentCardIdentity(host) !== originIdentity) return false;
    host.localReceipt = nextReceipt;
    host.dispatchEvent(
      new CustomEvent<NativeInteractiveCardSubmitDetail>('card-submit', {
        detail,
        bubbles: true,
        composed: true,
      }),
    );
    return true;
  } catch (cause) {
    if (currentCardIdentity(host) === originIdentity) {
      host.error = cause instanceof Error ? cause.message : String(cause);
    }
    return false;
  } finally {
    if (currentCardIdentity(host) === originIdentity) {
      host.submitting = false;
    }
  }
}

export async function submitChoiceCard(
  host: NativeInteractiveCardHost,
  card: InteractiveChoiceCard,
): Promise<void> {
  if (!host.canSubmitChoice(card)) return;
  const answers = resolveChoiceAnswers(card, host.selectedOptions, host.customInputs);
  const replyText = formatChoiceCardReply(card, answers);
  const summary = summarizeChoiceAnswers(card, answers);
  await host.emitSubmit({ card, replyText, summary });
}

export async function confirmDispatchInChat(
  host: NativeInteractiveCardHost,
  card: InteractiveDispatchCard,
): Promise<void> {
  if (host.locked) return;
  const selection = buildDispatchSelection(host);
  const replyText = formatDispatchCardReply(card, selection);
  const summary = summarizeDispatchSelection(selection);
  await host.emitSubmit({ card, replyText, summary });
}

export async function triggerDirectDispatch(
  host: NativeInteractiveCardHost,
  card: InteractiveDispatchCard,
): Promise<void> {
  if (host.locked || !host.onDispatch) return;
  const originIdentity = currentCardIdentity(host);
  const selection = buildDispatchSelection(host);
  const evaluated = evaluateDispatchCardRunCreate(selection);
  if (!evaluated.ok) {
    host.error = evaluated.reason;
    return;
  }
  host.dispatching = true;
  host.error = '';
  try {
    const result = await host.onDispatch(evaluated.params);
    if (currentCardIdentity(host) !== originIdentity) return;
    const summary = summarizeDispatchSelection(selection);
    if ('status' in result) {
      host.localReceipt = {
        phase: 'dispatch-uncertain',
        summary,
        message: result.message ?? 'Dispatch status unknown — check Runs before retrying',
      };
      return;
    }
    const runId = result.runId;
    host.localReceipt = { phase: 'dispatched', runId, summary };
    host.dispatchEvent(
      new CustomEvent<NativeInteractiveCardDispatchDetail>('card-dispatch', {
        detail: { card, runId, params: evaluated.params, summary },
        bubbles: true,
        composed: true,
      }),
    );
  } catch (cause) {
    if (currentCardIdentity(host) === originIdentity) {
      host.error = cause instanceof Error ? cause.message : String(cause);
    }
  } finally {
    if (currentCardIdentity(host) === originIdentity) {
      host.dispatching = false;
    }
  }
}

export async function notifyChatOfDispatchedRun(
  host: NativeInteractiveCardHost,
  card: InteractiveDispatchCard,
  runId: string,
): Promise<void> {
  if (host.disabled || host.localNotifiedChat || host.submitting) return;
  const originIdentity = currentCardIdentity(host);
  const replyText = `Dispatched run ${runId} for "${card.title}" (${host.project.trim()} / ${host.task.trim()}).`;
  const summary = `Dispatched ${runId}`;
  host.submitting = true;
  try {
    if (host.onSubmitReply) {
      const outcome = await host.onSubmitReply({ card, replyText, summary });
      if (currentCardIdentity(host) !== originIdentity) return;
      if (outcome === false || (typeof outcome === 'object' && outcome.status === 'failed')) {
        host.error = 'Could not notify chat.';
        return;
      }
    }
    if (currentCardIdentity(host) !== originIdentity) return;
    host.localNotifiedChat = true;
    host.dispatchEvent(
      new CustomEvent<NativeInteractiveCardSubmitDetail>('card-submit', {
        detail: { card, replyText, summary },
        bubbles: true,
        composed: true,
      }),
    );
  } catch (cause) {
    if (currentCardIdentity(host) === originIdentity) {
      host.error = cause instanceof Error ? cause.message : String(cause);
    }
  } finally {
    if (currentCardIdentity(host) === originIdentity) {
      host.submitting = false;
    }
  }
}

export async function submitReviewGateAction(
  host: NativeInteractiveCardHost,
  card: InteractiveReviewGateCard,
  action: InteractiveReviewGateAction,
): Promise<void> {
  if (host.locked) return;
  const note = host.gateNote.trim();
  const replyText = formatReviewGateCardReply(card, {
    actionId: action.id,
    actionLabel: action.label,
    ...(note ? { note } : {}),
  });
  const summary = note ? `${action.label} · ${note}` : action.label;
  await host.emitSubmit({ card, replyText, summary });
}

export async function submitConfirmCard(
  host: NativeInteractiveCardHost,
  card: InteractiveConfirmCard,
  decision: 'confirm' | 'cancel',
): Promise<void> {
  if (host.locked) return;
  const note = host.confirmNote.trim();
  const replyText = formatConfirmCardReply(card, {
    decision,
    ...(note ? { note } : {}),
  });
  const { confirmText, cancelText } = resolveConfirmCardLabels(card);
  const actionLabel = decision === 'confirm' ? confirmText : cancelText;
  const summary = note ? `${actionLabel} · ${note}` : actionLabel;
  await host.emitSubmit({ card, replyText, summary });
}
