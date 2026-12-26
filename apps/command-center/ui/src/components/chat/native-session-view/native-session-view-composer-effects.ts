import {
  Methods,
  type NativeChatAttachmentRef,
  type NativeCommandReceipt,
  type NativeSessionInfo,
  type NativeSessionSendResult,
} from '@farmslot/protocol';
import { nativeMessageCancelable, nativeMessageDropped } from '@farmslot/protocol/client-cache';

import { safeLsRemove, safeLsSet } from '../../../utils/storage.js';
import { navigateHash } from '../../../utils/url-state.js';
import {
  composeDraftMessage,
  markFiles,
  orderDraftItems,
  placeDraftTokens,
} from '../inline-token-draft.js';
import type { DraftNativeAttachment } from '../native-attachments.js';
import type { NativeQueuedFollowUp } from '../native-composer-actions.js';
import {
  type NativeDisplayMode,
  nextNativeDisplayMode,
  writeNativeDisplayMode,
} from '../native-display-mode.js';
import {
  draftAttachmentsKey,
  keepSentPreviews,
  readDraftAttachments,
  releaseDraftAttachments,
} from '../native-draft-attachments-store.js';
import { splitDraftItems } from '../native-pasted-text.js';
import type { NativeSessionSteerChip } from '../native-session-steer-model.js';
import {
  dispatchSlashCommand,
  isKnownSlashCommandDraft,
  matchSlashCommandQuery,
  mergeSlashCommandCatalog,
  type NativeSlashCommandSpec,
  selectSlashCommandItem,
} from '../native-slash-commands.js';
import { mergeDictatedText } from '../voice-dictation-controller.js';

import { runSessionAction } from './native-session-view-action-effects.js';
import { uploadDraftAttachment } from './native-session-view-card-attachment-effects.js';
import { composerField } from './native-session-view-composer-field.js';
import {
  applyMessageContextPrefix,
  computeCanResumeSend,
  currentVoiceComposerScope,
  isLaunchReady,
} from './native-session-view-model.js';
import type { NativeSessionViewState } from './native-session-view-state.js';
import type { LocalCommand } from './native-session-view-types.js';

export function applyDisplayMode(
  host: NativeSessionViewState,
  next: NativeDisplayMode,
  notice = '',
): void {
  host.displayMode = next;
  writeNativeDisplayMode(next);
  host.collapsedVerboseTools = new Set();
  host.slashNotice = notice;
}

export function cycleDisplayMode(host: NativeSessionViewState): void {
  applyDisplayMode(host, nextNativeDisplayMode(host.displayMode));
}

export function toggleQuietTurn(host: NativeSessionViewState, turnKey: string): void {
  const next = new Set(host.expandedQuietTurns);
  if (!next.delete(turnKey)) next.add(turnKey);
  host.expandedQuietTurns = next;
}

export function handleSelectSlashCommand(
  host: NativeSessionViewState,
  spec: NativeSlashCommandSpec,
): void {
  const action = selectSlashCommandItem(spec, {
    supportsNativeCompaction: Boolean(host.session?.capabilities.contextCompaction),
  });
  if (action.kind === 'set-display-mode') {
    applyDisplayMode(host, action.mode, action.notice);
    host.draft = '';
    if (host.selectedId) safeLsRemove(host.sessionKey(`draft:${host.selectedId}`));
  } else if (action.kind === 'update-draft') {
    host.draft = action.draft;
    if (host.selectedId) safeLsSet(host.sessionKey(`draft:${host.selectedId}`), host.draft);
    host.slashNotice = action.notice ?? '';
  }
  host.slashActiveIndex = 0;
  host.slashDismissedDraft = '';
  composerField(host, false)?.focus();
}

export function startVoiceDictation(
  host: NativeSessionViewState,
  target: 'draft' | 'new-prompt',
): void {
  const originScope = currentVoiceComposerScope(host);
  void host.voiceDictation.start(host.voiceSttCapability, target, (text) => {
    if (currentVoiceComposerScope(host) !== originScope) return;
    if (target === 'new-prompt') {
      host.prompt = mergeDictatedText(host.prompt, text);
      safeLsSet(host.key('new-prompt'), host.prompt);
      return;
    }
    host.draft = mergeDictatedText(host.draft, text);
    safeLsSet(host.sessionKey(`draft:${host.selectedId}`), host.draft);
  });
}

export function openQuickAsksSettings(): void {
  navigateHash('#config/settings?section=quick-asks');
}

export function canSubmitPrompt(host: NativeSessionViewState): boolean {
  return host.selectedId
    ? Boolean(host.session && (host.canSend || computeCanResumeSend(host, host.session)))
    : Boolean(host.connected && !host.busy && (host.ensureSession || isLaunchReady(host)));
}

export function applyQuickSteerChip(
  host: NativeSessionViewState,
  chip: NativeSessionSteerChip,
): void {
  if (chip.submit && canSubmitPrompt(host) && !host.busy && host.session?.state !== 'running') {
    host.slashActiveIndex = 0;
    host.slashDismissedDraft = '';
    if (host.slashNotice) host.slashNotice = '';
    void host.submitPrompt(chip.prompt).catch((err: unknown) => {
      host.error = err instanceof Error ? err.message : String(err);
    });
    return;
  }
  host.draft = chip.prompt;
  host.slashActiveIndex = 0;
  host.slashDismissedDraft = '';
  if (host.slashNotice) host.slashNotice = '';
  if (host.selectedId) safeLsSet(host.sessionKey(`draft:${host.selectedId}`), host.draft);
  void host.updateComplete.then(() => {
    const field = composerField(host, false);
    field?.focus();
    field?.setSelectionRange(field.value.length, field.value.length);
  });
}

/** Releases the sent message; one the host failed without submitting goes back to the composer. */
export function releaseLocalCommand(
  host: NativeSessionViewState,
  receipt?: NativeCommandReceipt,
): void {
  const command = host.localCommand;
  const text = command?.text;
  safeLsRemove(host.sessionKey(`command:${host.selectedId}`));
  safeLsRemove(host.legacyCopilotSessionKey(`command:${host.selectedId}`));
  host.localCommand = undefined;
  host.reconcileQueuedCardReceipts(receipt ? [receipt] : undefined);
  if (!text || !nativeMessageDropped(receipt) || command?.origin === 'card') return;
  host.draft = [text, host.draft.trim()].filter(Boolean).join('\n\n');
  safeLsSet(host.sessionKey(`draft:${host.selectedId}`), host.draft);
}

/** Move only unsent composer text, pasted or typed, when the operator changes launch targets. */
export function takeUnsentDraft(host: NativeSessionViewState): string {
  const typed = host.selectedId ? host.draft : host.prompt;
  const key = draftAttachmentsKey(host, !host.selectedId);
  const held = readDraftAttachments(key).filter((item) => item.pastedText !== undefined);
  // Files stay behind, so what is left of the draft must not name them.
  const text = markFiles(
    held.length ? composeDraftMessage({ draft: typed, items: held }) : typed,
    [],
  );
  releaseDraftAttachments(key, held);
  if (host.selectedId) {
    host.draft = '';
    safeLsRemove(host.sessionKey(`draft:${host.selectedId}`));
  } else {
    host.prompt = '';
    safeLsRemove(host.key('new-prompt'));
  }
  return text;
}

export function prepareUnsentDraft(host: NativeSessionViewState, text: string): void {
  if (!text) return;
  if (host.selectedId) {
    host.draft = text;
    safeLsSet(host.sessionKey(`draft:${host.selectedId}`), text);
  } else {
    host.prompt = text;
    safeLsSet(host.key('new-prompt'), text);
  }
}

export async function submitPrompt(host: NativeSessionViewState, text: string): Promise<void> {
  if (!text.trim()) return;
  if (host.session && host.selectedId) {
    host.draft = text;
    safeLsSet(host.sessionKey(`draft:${host.selectedId}`), text);
    await host.send();
  } else {
    host.prompt = text;
    safeLsSet(host.key('new-prompt'), text);
    await host.create();
  }
}

function handleLocalSlashDispatch(
  host: NativeSessionViewState,
): { handled: true } | { handled: false; promptText: string; skipContextPrefix: boolean } {
  let promptText = host.draft.trim();
  let skipContextPrefix = false;
  if (!promptText) return { handled: false, promptText, skipContextPrefix };
  const supportsNativeCompaction = Boolean(host.session?.capabilities.contextCompaction);
  const slash = dispatchSlashCommand(host.draft, { supportsNativeCompaction });
  if (slash.kind === 'set-display-mode') {
    applyDisplayMode(host, slash.mode, slash.notice);
    host.draft = '';
    if (host.selectedId) safeLsRemove(host.sessionKey(`draft:${host.selectedId}`));
    host.slashActiveIndex = 0;
    host.slashDismissedDraft = '';
    return { handled: true };
  }
  if (slash.kind === 'update-draft') {
    host.draft = slash.draft;
    if (host.selectedId) safeLsSet(host.sessionKey(`draft:${host.selectedId}`), host.draft);
    host.slashNotice = slash.notice ?? '';
    host.slashActiveIndex = 0;
    host.slashDismissedDraft = '';
    return { handled: true };
  }
  if (slash.kind === 'send-prompt') {
    promptText = slash.prompt;
    skipContextPrefix = true;
    host.slashNotice = slash.native ? 'Compacting context natively…' : '';
  } else {
    const catalog = mergeSlashCommandCatalog(host.session?.availableCommands, {
      supportsNativeCompaction,
    });
    if (isKnownSlashCommandDraft(host.draft, catalog)) {
      skipContextPrefix = true;
      host.slashNotice = '';
    }
  }
  return { handled: false, promptText, skipContextPrefix };
}

/** `steer`: the message joins the running turn when the host can take it there. */
export async function sendNativeMessage(
  host: NativeSessionViewState,
  delivery?: 'steer',
): Promise<void> {
  const hasDraft = Boolean(host.draft.trim());
  const held = host.draftAttachments ?? [];
  const reply = host.replyTarget;
  const slashResult = handleLocalSlashDispatch(host);
  if (slashResult.handled) return;
  const needsResume = !host.canSend && computeCanResumeSend(host, host.session);
  if ((!host.canSend && !needsResume) || (!hasDraft && !held.length) || !host.session) return;
  const items = orderDraftItems(placeDraftTokens(slashResult.promptText, held), held);
  const currentAttachments = splitDraftItems(items).files;
  if (currentAttachments.some((item) => item.status === 'uploading')) {
    host.error = 'Wait for attachments to finish uploading before sending.';
    return;
  }
  const composed = composeDraftMessage({ draft: slashResult.promptText, items, reply });
  // Every chip the draft named is gone: a view elsewhere sent or removed them.
  if (!composed) return;
  const text = slashResult.skipContextPrefix ? composed : applyMessageContextPrefix(host, composed);
  if (needsResume) {
    await host.create(host.session, { text, attachments: items });
    return;
  }
  const sentDraft = host.draft;
  const revision = host.revision;
  const uploadedRefs: NativeChatAttachmentRef[] = [];
  for (const item of currentAttachments) {
    const ref = await uploadDraftAttachment(host, item.attachmentId);
    // The view moved to another conversation, or the draft changed while uploading: keep edits.
    if (revision !== host.revision || host.draft !== sentDraft || host.replyTarget !== reply) {
      return;
    }
    const edited = (held: DraftNativeAttachment) =>
      host.pastePreviewId === held.attachmentId || !host.draftAttachments.includes(held);
    if (items.some((held) => held.comment && edited(held))) {
      host.error = 'Not sent: a comment was being edited while files uploaded. Send again.';
      return;
    }
    if (!ref) {
      host.error = `Attachment "${item.filename}" failed to upload. Retry or remove it before sending.`;
      return;
    }
    uploadedRefs.push(ref);
  }
  const command: LocalCommand = {
    sessionId: host.session.id,
    executionNodeId: host.session.executionNodeId,
    generation: host.session.generation,
    commandId: crypto.randomUUID(),
    text: markFiles(text, items),
    ...(uploadedRefs.length ? { attachments: uploadedRefs } : {}),
  };
  if (!safeLsSet(host.sessionKey(`command:${command.sessionId}`), JSON.stringify(command))) {
    host.error =
      'Browser storage is unavailable. Enable storage to preserve delivery receipts across refresh.';
    return;
  }
  if (items.length) {
    keepSentPreviews(host, currentAttachments);
    releaseDraftAttachments(draftAttachmentsKey(host, false), items);
  }
  if (host.replyTarget === reply) host.replyTarget = undefined;
  host.localCommand = command;
  host.draft = '';
  safeLsRemove(host.sessionKey(`draft:${command.sessionId}`));
  await host.deliver(command, delivery);
}

/** Sends a command already kept as this session's pending message. */
export async function deliverLocalCommand(
  host: NativeSessionViewState,
  command: LocalCommand,
  delivery?: 'steer',
): Promise<NativeSessionSendResult | undefined> {
  const revision = host.revision;
  // A first message can finish uploading after the reader opened another conversation.
  const shown =
    host.selectedId === command.sessionId && host.selectedNodeId === command.executionNodeId;
  if (shown) host.error = '';
  try {
    return await host.api.request<NativeSessionSendResult>(Methods.NATIVE_SESSION_SEND, {
      sessionId: command.sessionId,
      executionNodeId: command.executionNodeId,
      commandId: command.commandId,
      text: command.text,
      ...(command.attachments?.length
        ? { attachments: command.attachments.map((att) => ({ attachmentId: att.attachmentId })) }
        : {}),
      ...(delivery ? { delivery } : {}),
      ...(host.worker ? { worker: host.workerControl } : {}),
    });
  } catch (error) {
    if (shown && revision === host.revision) {
      host.error = `${(error as Error).message}. Delivery is unconfirmed; this message will not be resent.`;
    }
    return undefined;
  } finally {
    host.schedule(0);
  }
}

/** Edit: the host removes the queued message, and its release puts the text back here. */
export async function editQueuedCommand(host: NativeSessionViewState): Promise<void> {
  const commandId = host.localCommand?.commandId;
  const receipt = host.receipts.find((item) => item.commandId === commandId);
  if (commandId && nativeMessageCancelable(host.session, receipt)) {
    await runSessionAction(host, Methods.NATIVE_SESSION_CANCEL, { commandId });
  }
}

export async function cancelQueuedFollowUp(
  host: NativeSessionViewState,
  item: NativeQueuedFollowUp,
): Promise<void> {
  const receipt = host.receipts.find((entry) => entry.commandId === item.commandId);
  if (nativeMessageCancelable(host.session, receipt)) {
    await runSessionAction(host, Methods.NATIVE_SESSION_CANCEL, { commandId: item.commandId });
  }
}

/** Slash-command popup matches for the draft, and whether it is a local display-mode command. */
export function resolveDraftSlashState(host: NativeSessionViewState, session: NativeSessionInfo) {
  const supportsNativeCompaction = Boolean(session.capabilities.contextCompaction);
  const slashCatalog = mergeSlashCommandCatalog(session.availableCommands, {
    supportsNativeCompaction,
  });
  const slashMatches =
    host.draft && host.draft !== host.slashDismissedDraft
      ? matchSlashCommandQuery(host.draft, slashCatalog)
      : [];
  const localSlashReady =
    Boolean(host.draft.trim()) &&
    dispatchSlashCommand(host.draft, { supportsNativeCompaction }).kind === 'set-display-mode';
  return { slashMatches, localSlashReady };
}
