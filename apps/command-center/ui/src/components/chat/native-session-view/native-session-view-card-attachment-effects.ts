import {
  type InteractiveCardReceipt,
  Methods,
  type NativeChatAttachmentRef,
  type NativeCommandReceipt,
  reconcileQueuedCardReceipt,
  type RunCreateParams,
  type RunCreateResult,
  splitScopedCardKey,
} from '@farmslot/protocol';

import { gateway } from '../../../gateway-client.js';
import { refreshCardReceipts, shareCardReceipt } from '../../../utils/native-card-receipt-sync.js';
import {
  activeDispatchReceipts,
  deletePersistedCardReceipt,
  DISPATCH_UNCERTAIN_MESSAGE,
  isConfirmedPreAdmissionRejection,
  loadPersistedCardReceipts,
  notifyCardReceiptListeners,
  ownPersistedCardReceipts,
  savePersistedCardReceipt,
  syncedCardReceipt,
} from '../../../utils/native-session-card-receipts.js';
import {
  currentUploadRef,
  extractFilesFromDataTransfer,
  uploadNativeAttachment,
  validateDraftAttachments,
} from '../native-attachments.js';
import {
  discardDraftAttachments,
  draftAttachmentsKey,
  patchDraftAttachment,
} from '../native-draft-attachments-store.js';
import type {
  NativeInteractiveCardSubmitDetail,
  NativeInteractiveCardSubmitOutcome,
} from '../native-interactive-card.js';
import { splitDraftItems } from '../native-pasted-text.js';

import { pasteText } from './native-session-view-composer-extras.js';
import { addComposerItems, composerField } from './native-session-view-composer-field.js';
import {
  currentAttachmentTarget,
  currentMultimodalCapabilities,
} from './native-session-view-model.js';
import { trackPendingCommand } from './native-session-view-outbox.js';
import { nativeSends } from './native-session-view-sent-commands.js';
import type { NativeSessionViewState } from './native-session-view-state.js';
import type { LocalCommand } from './native-session-view-types.js';

/** A run worker's conversation and a fixture have no links record of their own to sync through. */
function syncTarget(host: NativeSessionViewState, cardKey: string) {
  return host.fixture || host.worker ? undefined : splitScopedCardKey(cardKey);
}

function shareReceipt(
  host: NativeSessionViewState,
  cardKey: string,
  receipt: InteractiveCardReceipt,
): void {
  if (syncTarget(host, cardKey)) shareCardReceipt(cardKey, receipt);
}

export function recordCardReceipt(
  host: NativeSessionViewState,
  cardKey: string,
  receipt: InteractiveCardReceipt,
): void {
  host.cardReceipts = new Map(host.cardReceipts).set(cardKey, receipt);
  // Other views and the Co-Pilot attention badge read the same store; without it, keep it local.
  if (savePersistedCardReceipt(cardKey, receipt)) notifyCardReceiptListeners();
  shareReceipt(host, cardKey, receipt);
}

export function reconcileQueuedCardReceipts(
  host: NativeSessionViewState,
  extraReceipts?: readonly NativeCommandReceipt[],
): void {
  if (!host.cardReceipts?.size) return;
  const activeNode = host.session?.executionNodeId ?? host.selectedNodeId;
  const activeSessionId = host.session?.id ?? host.selectedId;
  if (!activeSessionId) return;
  const activePrefix = `${activeNode}:${activeSessionId}:`;
  const commands = extraReceipts ? [...host.receipts, ...extraReceipts] : host.receipts;
  let changed = false;
  const next = new Map(host.cardReceipts);
  for (const [key, receipt] of host.cardReceipts) {
    if (receipt.phase !== 'queued' || !key.startsWith(activePrefix)) continue;
    const reconciled = reconcileQueuedCardReceipt(receipt, commands, host.transcript.events);
    if (reconciled !== receipt) {
      changed = true;
      if (reconciled) {
        next.set(key, reconciled);
        savePersistedCardReceipt(key, reconciled);
        shareReceipt(host, key, reconciled);
      } else {
        next.delete(key);
        deletePersistedCardReceipt(key);
      }
    }
  }
  if (changed) host.cardReceipts = next;
}

export async function sendInteractiveReply(
  host: NativeSessionViewState,
  text: string,
): Promise<NativeInteractiveCardSubmitOutcome> {
  const trimmed = text.trim();
  const originSession = host.session;
  const originRevision = host.revision;
  if (!host.canSend || !trimmed || !originSession) return { status: 'failed' };
  const command: LocalCommand = {
    sessionId: originSession.id,
    executionNodeId: originSession.executionNodeId,
    generation: originSession.generation,
    commandId: crypto.randomUUID(),
    text: trimmed,
    origin: 'card',
  };
  if (!trackPendingCommand(host, command)) return { status: 'failed' };
  const result = await host.deliver(command);
  // Unconfirmed: the reply may have arrived, and its Retry sends the same one. The card waits on it.
  if (!result && nativeSends.state(command.commandId)?.phase === 'failed')
    return { status: 'queued', commandId: command.commandId };
  if (host.revision !== originRevision || host.session?.id !== originSession.id) {
    return { status: 'failed' };
  }
  if (!result) return { status: 'failed' };
  if (result.queued && !result.submitted) {
    return { status: 'queued', commandId: result.commandId || command.commandId };
  }
  return { status: 'submitted' };
}

export async function handleInteractiveCardSubmit(
  host: NativeSessionViewState,
  cardKey: string,
  detail: NativeInteractiveCardSubmitDetail,
): Promise<NativeInteractiveCardSubmitOutcome> {
  const originRevision = host.revision;
  const originSessionId = host.session?.id;
  const outcome = await sendInteractiveReply(host, detail.replyText);
  if (host.revision !== originRevision || host.session?.id !== originSessionId) {
    // Read back when the conversation reopens.
    if (typeof outcome === 'object' && outcome.status === 'queued')
      savePersistedCardReceipt(cardKey, {
        phase: 'queued',
        commandId: outcome.commandId,
        summary: detail.summary,
      });
    return { status: 'failed' };
  }
  if (typeof outcome === 'object' && outcome.status === 'queued') {
    if (host.cardReceipts.get(cardKey)?.phase !== 'dispatched') {
      const queuedReceipt: InteractiveCardReceipt = {
        phase: 'queued',
        commandId: outcome.commandId,
        summary: detail.summary,
      };
      const reconciled = reconcileQueuedCardReceipt(
        queuedReceipt,
        host.receipts,
        host.transcript.events,
      );
      if (!reconciled) return { status: 'failed' };
      host.recordCardReceipt(cardKey, reconciled);
      return reconciled.phase === 'submitted' ? { status: 'submitted' } : outcome;
    }
    return outcome;
  }
  if (outcome === true || (typeof outcome === 'object' && outcome.status === 'submitted')) {
    if (host.cardReceipts.get(cardKey)?.phase !== 'dispatched') {
      host.recordCardReceipt(cardKey, { phase: 'submitted', summary: detail.summary });
    }
    return outcome;
  }
  return { status: 'failed' };
}

export function buildDispatchCardGatewayRequest(params: RunCreateParams): {
  method: typeof Methods.RUN_CREATE | typeof Methods.RUN_CREATE_NATIVE;
  payload: RunCreateParams;
} {
  const method = params.transport === 'native' ? Methods.RUN_CREATE_NATIVE : Methods.RUN_CREATE;
  const executionTemplateId = params.executionTemplateId?.trim() || undefined;
  const qaProfileId = params.qaProfileId?.trim() || undefined;
  const payload: RunCreateParams = { ...params };
  if (executionTemplateId) {
    payload.executionTemplateId = executionTemplateId;
  } else {
    delete payload.executionTemplateId;
  }
  if (qaProfileId) {
    payload.qaProfileId = qaProfileId;
  } else {
    delete payload.qaProfileId;
  }
  return { method, payload };
}

function settleDispatch(
  host: NativeSessionViewState,
  cardKey: string,
  receipt: InteractiveCardReceipt,
): void {
  savePersistedCardReceipt(cardKey, receipt);
  shareReceipt(host, cardKey, receipt);
  host.cardReceipts = loadPersistedCardReceipts();
  notifyCardReceiptListeners();
}

type DispatchOutcome = { runId: string } | { status: 'uncertain'; message?: string };

function dispatchLockOutcome(
  receipt: InteractiveCardReceipt | undefined,
): DispatchOutcome | undefined {
  if (receipt?.phase === 'dispatched') return { runId: receipt.runId };
  if (receipt?.phase === 'dispatching' || receipt?.phase === 'dispatch-uncertain')
    return { status: 'uncertain', message: DISPATCH_UNCERTAIN_MESSAGE };
  return undefined;
}

function ownDispatchLock(cardKey: string): InteractiveCardReceipt | undefined {
  const receipt = ownPersistedCardReceipts().get(cardKey);
  return dispatchLockOutcome(receipt) ? receipt : undefined;
}

/** Ends this tab's hold on a card that is not being dispatched after all. */
function unlockDispatch(host: NativeSessionViewState, cardKey: string): void {
  activeDispatchReceipts.delete(cardKey);
  host.cardReceipts = loadPersistedCardReceipts();
  notifyCardReceiptListeners();
}

/**
 * Asks the gateway whether another device settled this card, since this one may not have heard yet.
 * Returns that device's dispatch; throws, with the card unlocked, when no run may start here.
 */
async function dispatchedElsewhere(
  host: NativeSessionViewState,
  cardKey: string,
  target: Parameters<typeof refreshCardReceipts>[0],
): Promise<DispatchOutcome | undefined> {
  const asked = await refreshCardReceipts(target);
  // Another tab may have started this dispatch during the read.
  const receipt = syncedCardReceipt(cardKey) ?? ownDispatchLock(cardKey);
  if (asked && !receipt) return undefined;
  unlockDispatch(host, cardKey);
  if (!asked)
    throw new Error('Could not check this card with the gateway. Nothing was dispatched; retry.');
  const outcome = dispatchLockOutcome(receipt);
  if (!outcome) throw new Error('This card was already answered on another device.');
  return outcome;
}

export async function handleInteractiveCardDispatch(
  host: NativeSessionViewState,
  cardKey: string,
  params: RunCreateParams,
): Promise<DispatchOutcome> {
  const persistedReceipts = loadPersistedCardReceipts();
  const existing =
    activeDispatchReceipts.get(cardKey) ??
    persistedReceipts.get(cardKey) ??
    host.cardReceipts.get(cardKey);
  const locked = dispatchLockOutcome(existing);
  if (locked) {
    host.cardReceipts = persistedReceipts;
    return locked;
  }
  const summary = [
    params.project,
    params.ticketOrPr,
    params.flowType,
    [params.runner, params.model, params.effort].filter(Boolean).join(' / '),
  ]
    .filter(Boolean)
    .join(' · ');
  const pendingReceipt: InteractiveCardReceipt = { phase: 'dispatching', summary };
  // Locked in memory only while the gateway is asked: a reload then has nothing to recover.
  activeDispatchReceipts.set(cardKey, pendingReceipt);
  host.cardReceipts = loadPersistedCardReceipts();
  notifyCardReceiptListeners();
  const target = syncTarget(host, cardKey);
  const elsewhere = target && (await dispatchedElsewhere(host, cardKey, target));
  if (elsewhere) return elsewhere;
  // Persist pending dispatch intent BEFORE sending `run.create` so navigating away or remounting
  // mid-flight keeps the card locked and updates live when the gateway responds.
  if (!savePersistedCardReceipt(cardKey, pendingReceipt)) {
    unlockDispatch(host, cardKey);
    throw new Error(
      'Browser storage is unavailable — cannot safely lock dispatch. Use Confirm in chat instead.',
    );
  }

  try {
    const { method, payload } = buildDispatchCardGatewayRequest(params);
    const result = await gateway.request<RunCreateResult>(method, payload);
    const runId = result.run.id;
    activeDispatchReceipts.delete(cardKey);
    settleDispatch(host, cardKey, { phase: 'dispatched', runId, summary });
    return { runId };
  } catch (cause) {
    if (isConfirmedPreAdmissionRejection(cause)) {
      // Gateway proved pre-admission rejection: unlock the card so the operator can fix fields.
      deletePersistedCardReceipt(cardKey);
      unlockDispatch(host, cardKey);
      throw cause;
    }
    activeDispatchReceipts.delete(cardKey);
    // Generic server error (METHOD_ERROR/INTERNAL_ERROR) or transport drop may have committed.
    settleDispatch(host, cardKey, {
      phase: 'dispatch-uncertain',
      summary,
      message: DISPATCH_UNCERTAIN_MESSAGE,
    });
    return { status: 'uncertain', message: DISPATCH_UNCERTAIN_MESSAGE };
  }
}

export function revokeSentPreviews(host: NativeSessionViewState): void {
  if (!host.sentAttachmentPreviews?.size) return;
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    for (const url of host.sentAttachmentPreviews.values()) URL.revokeObjectURL(url);
  }
  host.sentAttachmentPreviews.clear();
}

export async function uploadDraftAttachment(
  host: NativeSessionViewState,
  attachmentId: string,
): Promise<NativeChatAttachmentRef | undefined> {
  const target = currentAttachmentTarget(host);
  const draft = host.draftAttachments.find((item) => item.attachmentId === attachmentId);
  const generation = host.session?.generation;
  // Its file is not back from storage, or never will be.
  if (!target || !draft || !generation || draft.stored) return undefined;
  const current = currentUploadRef(draft, generation);
  if (current) return current;
  // The upload outlives this view: its result belongs to the draft, wherever it is shown next.
  const key = draftAttachmentsKey(host, false);
  patchDraftAttachment(key, attachmentId, {
    status: 'uploading',
    progress: 0,
    error: undefined,
  });
  try {
    const ref = await uploadNativeAttachment(host.api, target, draft, (progress) => {
      patchDraftAttachment(key, attachmentId, { progress });
    });
    patchDraftAttachment(key, attachmentId, {
      status: 'uploaded',
      progress: 1,
      ref,
      staged: { generation, at: Date.now() },
    });
    return ref;
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    patchDraftAttachment(key, attachmentId, { status: 'error', error: message });
    return undefined;
  }
}

export function addDraftFiles(
  host: NativeSessionViewState,
  files: readonly File[],
  forNewSession: boolean,
): void {
  if (!files.length) return;
  const caps = currentMultimodalCapabilities(host);
  const existing = splitDraftItems(
    forNewSession ? host.newSessionAttachments : host.draftAttachments,
  ).files;
  const { accepted, errors } = validateDraftAttachments(files, existing.length, caps);
  if (errors.length) host.error = errors.join(' ');
  else if (accepted.length) host.error = '';
  if (!accepted.length) return;
  addComposerItems(host, accepted, forNewSession);
  if (forNewSession) return;
  for (const item of accepted) void uploadDraftAttachment(host, item.attachmentId);
}

export function removeDraftAttachment(
  host: NativeSessionViewState,
  attachmentId: string,
  forNewSession: boolean,
): void {
  discardDraftAttachments(draftAttachmentsKey(host, forNewSession), attachmentId);
}

export function handleComposerPaste(
  host: NativeSessionViewState,
  event: ClipboardEvent,
  forNewSession: boolean,
): void {
  if (composerField(host, forNewSession)?.pasteDraft(event.clipboardData)) {
    event.preventDefault();
    return;
  }
  const files = extractFilesFromDataTransfer(event.clipboardData);
  if (!files.length) {
    pasteText(host, event, forNewSession);
    return;
  }
  event.preventDefault();
  addDraftFiles(host, files, forNewSession);
}

export function handleComposerDragOver(host: NativeSessionViewState, event: DragEvent): void {
  if (!event.dataTransfer?.types?.includes('Files')) return;
  event.preventDefault();
  if (!host.dragOver) host.dragOver = true;
}

export function handleComposerDragLeave(host: NativeSessionViewState, event: DragEvent): void {
  const current = event.currentTarget as HTMLElement | null;
  const related = event.relatedTarget as Node | null;
  if (current && related && current.contains(related)) return;
  host.dragOver = false;
}

export function handleComposerDrop(
  host: NativeSessionViewState,
  event: DragEvent,
  forNewSession: boolean,
): void {
  host.dragOver = false;
  const files = extractFilesFromDataTransfer(event.dataTransfer);
  // Dropped text is the message box's own.
  if (!files.length) return;
  event.preventDefault();
  addDraftFiles(host, files, forNewSession);
}

export function triggerFilePicker(host: NativeSessionViewState, selector: string): void {
  const input = host.renderRoot.querySelector<HTMLInputElement>(selector);
  if (!input) return;
  input.value = '';
  input.click();
}
