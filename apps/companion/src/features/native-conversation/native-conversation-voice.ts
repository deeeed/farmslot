import type { NativeSessionSendResult } from '@farmslot/protocol';
import { nativeSendLabel } from '@farmslot/protocol/client-cache';
import { composeComposerMessage } from '@farmslot/protocol/native-session-models/composer-extras';

import { uploadCompanionAttachment } from '../../lib/native-attachments';
import type { SavedConversationControls } from '../../lib/native-conversation';
import {
  draftLacksVoiceText,
  VOICE_MESSAGE_SLOT,
  type VoiceClip,
  type VoiceClipHeldDraft,
} from '../voice-clips/voice-clip';

import { mergeDictatedTranscript } from './local-voice-dictation';
import {
  conversationStorage,
  errorMessage,
  type PendingCommand,
} from './native-conversation-controller.types';
import { createPendingCommand, nativeSessionScope } from './native-conversation-controller-helpers';
import {
  type ActionExecutionContext,
  deliverCommand,
  isShown,
  sendCommand,
} from './native-conversation-outbox';
import { nativeSends } from './native-conversation-sends';
import { uploadAttachmentsForSend } from './use-native-conversation-attachments';
import { voiceReceiptOutcome, type VoiceSendOutcome } from './voice-send-outcome';

const HELD_NOTHING: VoiceClipHeldDraft = { draft: '', pastes: [], files: [] };

type SavedControls = SavedConversationControls<PendingCommand>;

/** Changes a conversation's saved controls while no screen has them loaded. */
async function editSaved(
  storageKey: string,
  edit: (saved: SavedControls) => SavedControls,
): Promise<void> {
  const raw = await conversationStorage.read(storageKey);
  if (!raw) return;
  const saved = JSON.parse(raw) as SavedControls;
  const next = edit(saved);
  if (next !== saved) await conversationStorage.write(storageKey, JSON.stringify(next));
}

/** Moves what the composer holds into a voice message, so the next message can be written. */
function holdComposer(ctx: ActionExecutionContext): VoiceClipHeldDraft {
  const { drafts, attachments } = ctx;
  const held: VoiceClipHeldDraft = {
    draft: drafts.draftRef.current,
    pastes: drafts.pastesRef.current,
    reply: drafts.replyRef.current,
    files: attachments.attachmentsRef.current,
    storageKey: ctx.storageKey,
  };
  drafts.setPastes([]);
  drafts.setReply(undefined);
  attachments.attachmentsRef.current = [];
  attachments.setAttachments([]);
  // Not saved here: `clearHeldDraft` does that once the clip's own record is on disk.
  drafts.draftRef.current = '';
  drafts.setDraft('');
  return held;
}

/** Clears what a voice message took from its conversation's saved draft, unless that has changed. */
async function clearHeldDraft({ storageKey, draft }: VoiceClipHeldDraft): Promise<void> {
  if (storageKey === undefined) return;
  await editSaved(storageKey, (saved) =>
    (saved.draft ?? '') === draft ? { ...saved, draft: '', pastes: undefined } : saved,
  );
}

/** Gives a discarded voice message's typed text and files back, before what was typed since. */
function restoreComposer(ctx: ActionExecutionContext, held: VoiceClipHeldDraft): void {
  const { drafts, attachments } = ctx;
  drafts.setPastes([...held.pastes, ...drafts.pastesRef.current]);
  drafts.setReply(drafts.replyRef.current ?? held.reply);
  attachments.attachmentsRef.current = [...held.files, ...attachments.attachmentsRef.current];
  attachments.setAttachments(attachments.attachmentsRef.current);
  drafts.setDraftAction(
    [held.draft, drafts.draftRef.current].filter((text) => text.trim()).join('\n\n'),
  );
}

/** Adds a clip's text after what is typed. Call `saveDraft` next: this save is not awaited. */
function addToDraft({ drafts }: ActionExecutionContext, clip: VoiceClip): void {
  const draft = drafts.draftRef.current;
  if (!draftLacksVoiceText(clip, draft)) return;
  drafts.setDraftAction(mergeDictatedTranscript(draft, clip.transcript ?? ''));
}

/** Rejects when the draft is not on disk, unlike the save the composer runs while typing. */
function saveDraft({ drafts }: ActionExecutionContext): Promise<void> {
  return drafts.persist(drafts.draftRef.current, drafts.responsesRef.current);
}

/** Why a voice message cannot start now, without showing it as the conversation's error. */
function blockedReason(ctx: ActionExecutionContext): string | undefined {
  if (!ctx.conn.client || !ctx.writable) return 'This conversation cannot take a message now.';
  if (ctx.refs.mutation.current) return 'Another change to this conversation is still running.';
  try {
    ctx.assertCurrentControls('current');
    return undefined;
  } catch (cause) {
    return errorMessage(cause);
  }
}

async function buildVoiceCommand(
  ctx: ActionExecutionContext,
  clip: VoiceClip,
  generation: string,
): Promise<PendingCommand> {
  const client = ctx.conn.client!;
  const held = clip.held ?? HELD_NOTHING;
  const refs = await uploadAttachmentsForSend(held.files, async (attachmentId) => {
    const file = held.files.find((item) => item.attachmentId === attachmentId);
    return file && uploadCompanionAttachment(client, ctx.target, file, () => undefined);
  });
  const composed = composeComposerMessage({
    ...held,
    text: mergeDictatedTranscript(held.draft, clip.transcript ?? ''),
  });
  // A function, so that `$` in the message is not read as a replacement pattern.
  const text = held.wrapper?.replace(VOICE_MESSAGE_SLOT, () => composed) ?? composed;
  return {
    ...createPendingCommand(ctx.target, generation, text, refs),
    commandId: clip.commandId,
    voiceClip: true,
  };
}

/**
 * The clip shows and retries its own failure, so no outbox lists the message as well: neither this
 * conversation's, nor one saved under another route to the same session.
 */
async function leaveOutboxes(
  ctx: ActionExecutionContext,
  commandId: string,
  outboxKeys: readonly string[],
): Promise<void> {
  const { drafts, storageKey } = ctx;
  const others = (items: PendingCommand[] = []) =>
    items.filter((item) => item.commandId !== commandId);
  nativeSends.forget(commandId);
  for (const key of new Set([storageKey, ...outboxKeys])) {
    if (key === storageKey && isShown(ctx)) {
      if (others(drafts.pendingRef.current).length === drafts.pendingRef.current.length) continue;
      drafts.setPending(others(drafts.pendingRef.current));
      await drafts.persist(drafts.draftRef.current, drafts.responsesRef.current);
    } else {
      await editSaved(key, (saved) =>
        saved.outbox?.some((item) => item.commandId === commandId)
          ? { ...saved, outbox: others(saved.outbox) }
          : saved,
      );
    }
  }
}

/**
 * Sends a transcribed clip with what the composer held for it, leaving the composer alone. Every
 * attempt repeats one command, which the host accepts once.
 */
async function runVoiceSend(
  ctx: ActionExecutionContext,
  clip: VoiceClip,
): Promise<VoiceSendOutcome> {
  const { streaming, drafts, attachments, storageKey } = ctx;
  const blocked = blockedReason(ctx);
  if (blocked) return { status: 'not-now', reason: blocked };
  const { session } = streaming;
  if (!session || !nativeSendLabel(session.state))
    return { status: 'not-now', reason: 'This session is not taking messages now.' };
  // The screen can already be on another conversation than the clip it was asked to send.
  if (clip.scope !== nativeSessionScope(session) || ctx.target.sessionId !== session.id)
    return { status: 'not-now', reason: 'The conversation was left.' };
  try {
    // An earlier attempt whose conversation was left meanwhile is still in the saved outbox.
    const kept = drafts.pendingRef.current.find((item) => item.commandId === clip.commandId);
    let result: NativeSessionSendResult | undefined;
    if (kept) {
      result = await deliverCommand(ctx.conn.client!, storageKey, kept);
    } else {
      const command = await buildVoiceCommand(ctx, clip, session.generation);
      if (!isShown(ctx)) return { status: 'not-now', reason: 'The conversation was left.' };
      if (clip.held?.files.length) attachments.recordSentAttachmentPreviews(clip.held.files);
      result = await sendCommand(ctx, command);
    }
    if (result) {
      const outcome = voiceReceiptOutcome(result);
      if (outcome.status === 'failed') await leaveOutboxes(ctx, clip.commandId, clip.outboxKeys);
      return outcome;
    }
    const send = nativeSends.state(clip.commandId);
    if (!send) return { status: 'not-now', reason: 'The connection changed before it was sent.' };
    const error = send.phase === 'failed' ? send.error : 'No answer from the gateway.';
    await leaveOutboxes(ctx, clip.commandId, clip.outboxKeys);
    return { status: 'failed', error: `Not confirmed as sent: ${error}`, rejected: false };
  } catch (cause) {
    await leaveOutboxes(ctx, clip.commandId, clip.outboxKeys);
    return { status: 'failed', error: `Could not send: ${errorMessage(cause)}`, rejected: false };
  }
}

/** What a conversation does for its voice clips. */
export function voiceActions(ctx: ActionExecutionContext) {
  return {
    /** Sends a transcribed recording; the composer keeps what is being typed. */
    sendVoice: (clip: VoiceClip) => runVoiceSend(ctx, clip),
    holdForVoice: () => holdComposer(ctx),
    restoreFromVoice: (held: VoiceClipHeldDraft) => restoreComposer(ctx, held),
    clearHeldDraft,
    addVoiceText: (clip: VoiceClip) => addToDraft(ctx, clip),
    saveVoiceText: () => saveDraft(ctx),
    dropVoiceCommand: ({ commandId, outboxKeys }: VoiceClip) =>
      leaveOutboxes(ctx, commandId, outboxKeys),
    voiceOutboxKey: () => ctx.storageKey,
  };
}
