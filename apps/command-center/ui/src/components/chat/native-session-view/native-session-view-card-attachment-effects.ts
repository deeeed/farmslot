import {
  type InteractiveCardReceipt,
  Methods,
  type NativeChatAttachmentRef,
  type NativeCommandReceipt,
  reconcileQueuedCardReceipt,
  type RunCreateParams,
  type RunCreateResult,
} from '@farmslot/protocol';

import { gateway } from '../../../gateway-client.js';
import {
  activeDispatchReceipts,
  deletePersistedCardReceipt,
  DISPATCH_UNCERTAIN_MESSAGE,
  isConfirmedPreAdmissionRejection,
  loadPersistedCardReceipts,
  notifyCardReceiptListeners,
  savePersistedCardReceipt,
} from '../../../utils/native-session-card-receipts.js';
import { safeLsSet } from '../../../utils/storage.js';
import {
  type DraftNativeAttachment,
  extractFilesFromDataTransfer,
  uploadNativeAttachment,
  validateDraftAttachments,
} from '../native-attachments.js';
import type {
  NativeInteractiveCardSubmitDetail,
  NativeInteractiveCardSubmitOutcome,
} from '../native-interactive-card.js';

import {
  currentAttachmentTarget,
  currentMultimodalCapabilities,
} from './native-session-view-model.js';
import type { NativeSessionViewState } from './native-session-view-state.js';
import type { LocalCommand } from './native-session-view-types.js';

export function recordCardReceipt(
  host: NativeSessionViewState,
  cardKey: string,
  receipt: InteractiveCardReceipt,
): void {
  host.cardReceipts = new Map(host.cardReceipts).set(cardKey, receipt);
  // Other views and the Co-Pilot attention badge read the same store; without it, keep it local.
  if (savePersistedCardReceipt(cardKey, receipt)) notifyCardReceiptListeners();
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
  if (!safeLsSet(host.sessionKey(`command:${command.sessionId}`), JSON.stringify(command))) {
    host.error =
      'Browser storage is unavailable. Enable storage to preserve delivery receipts across refresh.';
    return { status: 'failed' };
  }
  host.localCommand = command;
  const result = await host.deliver(command);
  if (host.revision !== originRevision || host.session?.id !== originSession.id) {
    return { status: 'failed' };
  }
  if (!result || host.error) return { status: 'failed' };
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

export async function handleInteractiveCardDispatch(
  host: NativeSessionViewState,
  cardKey: string,
  params: RunCreateParams,
): Promise<{ runId: string } | { status: 'uncertain'; message?: string }> {
  const persistedReceipts = loadPersistedCardReceipts();
  const existing =
    activeDispatchReceipts.get(cardKey) ??
    persistedReceipts.get(cardKey) ??
    host.cardReceipts.get(cardKey);
  if (existing?.phase === 'dispatched') {
    host.cardReceipts = persistedReceipts;
    return { runId: existing.runId };
  }
  if (existing?.phase === 'dispatching' || existing?.phase === 'dispatch-uncertain') {
    host.cardReceipts = persistedReceipts;
    return { status: 'uncertain', message: DISPATCH_UNCERTAIN_MESSAGE };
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
  // Persist pending dispatch intent BEFORE sending `run.create` so navigating away or remounting
  // mid-flight keeps the card locked and updates live when the gateway responds.
  activeDispatchReceipts.set(cardKey, pendingReceipt);
  if (!savePersistedCardReceipt(cardKey, pendingReceipt)) {
    activeDispatchReceipts.delete(cardKey);
    host.cardReceipts = loadPersistedCardReceipts();
    notifyCardReceiptListeners();
    throw new Error(
      'Browser storage is unavailable — cannot safely lock dispatch. Use Confirm in chat instead.',
    );
  }
  host.cardReceipts = loadPersistedCardReceipts();
  notifyCardReceiptListeners();

  try {
    const { method, payload } = buildDispatchCardGatewayRequest(params);
    const result = await gateway.request<RunCreateResult>(method, payload);
    const runId = result.run.id;
    activeDispatchReceipts.delete(cardKey);
    savePersistedCardReceipt(cardKey, { phase: 'dispatched', runId, summary });
    host.cardReceipts = loadPersistedCardReceipts();
    notifyCardReceiptListeners();
    return { runId };
  } catch (cause) {
    activeDispatchReceipts.delete(cardKey);
    if (isConfirmedPreAdmissionRejection(cause)) {
      // Gateway proved pre-admission rejection: unlock the card so the operator can fix fields.
      deletePersistedCardReceipt(cardKey);
      host.cardReceipts = loadPersistedCardReceipts();
      notifyCardReceiptListeners();
      throw cause;
    }
    // Generic server error (METHOD_ERROR/INTERNAL_ERROR) or transport drop may have committed.
    savePersistedCardReceipt(cardKey, {
      phase: 'dispatch-uncertain',
      summary,
      message: DISPATCH_UNCERTAIN_MESSAGE,
    });
    host.cardReceipts = loadPersistedCardReceipts();
    notifyCardReceiptListeners();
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

export function revokeDraftPreviews(
  host: NativeSessionViewState,
  items?: readonly DraftNativeAttachment[],
): void {
  if (!items?.length || typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function')
    return;
  for (const item of items) {
    if (item.previewUrl && !host.sentAttachmentPreviews?.has(item.attachmentId)) {
      URL.revokeObjectURL(item.previewUrl);
    }
  }
}

export function updateDraftAttachment(
  host: NativeSessionViewState,
  attachmentId: string,
  patch: Partial<DraftNativeAttachment>,
): void {
  host.draftAttachments = host.draftAttachments.map((item) =>
    item.attachmentId === attachmentId ? { ...item, ...patch } : item,
  );
}

export async function uploadDraftAttachment(
  host: NativeSessionViewState,
  attachmentId: string,
): Promise<NativeChatAttachmentRef | undefined> {
  const target = currentAttachmentTarget(host);
  const draft = host.draftAttachments.find((item) => item.attachmentId === attachmentId);
  if (!target || !draft) return undefined;
  if (draft.status === 'uploaded' && draft.ref) return draft.ref;
  const revision = host.revision;
  updateDraftAttachment(host, attachmentId, {
    status: 'uploading',
    progress: 0,
    error: undefined,
  });
  try {
    const ref = await uploadNativeAttachment(host.api, target, draft, (progress) => {
      if (revision === host.revision) updateDraftAttachment(host, attachmentId, { progress });
    });
    if (revision === host.revision) {
      updateDraftAttachment(host, attachmentId, { status: 'uploaded', progress: 1, ref });
    }
    return ref;
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    if (revision === host.revision) {
      updateDraftAttachment(host, attachmentId, { status: 'error', error: message });
    }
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
  const existing = forNewSession ? host.newSessionAttachments : host.draftAttachments;
  const { accepted, errors } = validateDraftAttachments(files, existing.length, caps);
  if (errors.length) host.error = errors.join(' ');
  else if (accepted.length) host.error = '';
  if (!accepted.length) return;
  if (forNewSession) {
    host.newSessionAttachments = [...host.newSessionAttachments, ...accepted];
    return;
  }
  host.draftAttachments = [...host.draftAttachments, ...accepted];
  for (const item of accepted) void uploadDraftAttachment(host, item.attachmentId);
}

export function removeDraftAttachment(
  host: NativeSessionViewState,
  attachmentId: string,
  forNewSession: boolean,
): void {
  const list = forNewSession ? host.newSessionAttachments : host.draftAttachments;
  const target = list.find((item) => item.attachmentId === attachmentId);
  if (
    target?.previewUrl &&
    typeof URL !== 'undefined' &&
    typeof URL.revokeObjectURL === 'function'
  ) {
    URL.revokeObjectURL(target.previewUrl);
  }
  if (forNewSession) {
    host.newSessionAttachments = list.filter((item) => item.attachmentId !== attachmentId);
  } else {
    host.draftAttachments = list.filter((item) => item.attachmentId !== attachmentId);
  }
}

export function handleComposerPaste(
  host: NativeSessionViewState,
  event: ClipboardEvent,
  forNewSession: boolean,
): void {
  const files = extractFilesFromDataTransfer(event.clipboardData);
  if (!files.length) return;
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
  event.preventDefault();
  host.dragOver = false;
  const files = extractFilesFromDataTransfer(event.dataTransfer);
  if (files.length) addDraftFiles(host, files, forNewSession);
}

export function triggerFilePicker(host: NativeSessionViewState, selector: string): void {
  const input = host.renderRoot.querySelector<HTMLInputElement>(selector);
  if (!input) return;
  input.value = '';
  input.click();
}
