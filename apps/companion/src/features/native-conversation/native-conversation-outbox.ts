import { useSyncExternalStore } from 'react';

import {
  Methods,
  type NativeSessionSendResult,
  type NativeSessionTargetParams,
} from '@farmslot/protocol';
import { nativeSendLabel } from '@farmslot/protocol/client-cache';
import {
  composeComposerMessage,
  type ComposerPaste,
  type ComposerReplyTarget,
} from '@farmslot/protocol/native-session-models/composer-extras';
import { NativeSendQueue } from '@farmslot/protocol/native-session-models/queued-followups';

import type { CompanionDraftAttachment } from '../../lib/native-attachments';

import {
  type AssertControlsFn,
  type ConversationConnectionContext,
  type ConversationSharedRefs,
  conversationStorage,
  errorMessage,
  type GatewayClient,
  type MutateFn,
  type NativeCardSendOutcome,
  type PendingCommand,
} from './native-conversation-controller.types';
import { createPendingCommand } from './native-conversation-controller-helpers';
import {
  uploadAttachmentsForSend,
  type useNativeConversationAttachments,
} from './use-native-conversation-attachments';
import type { useNativeConversationDrafts } from './use-native-conversation-drafts';
import type { useNativeConversationStreaming } from './use-native-conversation-streaming';

/** Every conversation's sends: one that is left keeps sending what was queued there. */
export const nativeSends = new NativeSendQueue();

/** A send's answer changes no React state; the outbox rows read it from the queue. */
export function useNativeSendUpdates(): void {
  useSyncExternalStore(
    nativeSends.subscribe,
    () => nativeSends.revision,
    () => 0,
  );
}

export interface ActionExecutionContext {
  conn: ConversationConnectionContext;
  storageKey: string;
  target: NativeSessionTargetParams;
  writable: boolean;
  streaming: ReturnType<typeof useNativeConversationStreaming>;
  drafts: ReturnType<typeof useNativeConversationDrafts>;
  attachments: ReturnType<typeof useNativeConversationAttachments>;
  refs: ConversationSharedRefs;
  assertCurrentControls: AssertControlsFn;
  mutate: MutateFn;
  setBusy: (value: boolean) => void;
  setError: (value: string) => void;
}

/** What the composer held for a message, to put back when the message never left. */
interface UnsentMessage {
  draft: string;
  pastes: ComposerPaste[];
  reply?: ComposerReplyTarget;
  files: CompanionDraftAttachment[];
}

/** Sends a stored message once its conversation's earlier ones are answered. */
export function deliverCommand(
  client: NonNullable<GatewayClient>,
  storageKey: string,
  command: PendingCommand,
  ready?: () => Promise<void>,
): Promise<NativeSessionSendResult | undefined> {
  const {
    generation: _generation,
    attachmentRefs: _refs,
    origin: _origin,
    editedText: _edited,
    ...request
  } = command;
  return nativeSends.run(storageKey, command.commandId, async () => {
    await ready?.();
    return client.request<NativeSessionSendResult>(Methods.NATIVE_SESSION_SEND, request, 30_000);
  });
}

const isShown = ({ refs, storageKey }: ActionExecutionContext) =>
  refs.alive.current && refs.currentStorageKey.current === storageKey;

/** Puts a message that never left back in the composer, before what was typed since. */
async function restoreUnsentMessage(
  { drafts, attachments }: ActionExecutionContext,
  command: PendingCommand,
  unsent: UnsentMessage | undefined,
): Promise<void> {
  drafts.setPending(
    drafts.pendingRef.current.filter((item) => item.commandId !== command.commandId),
  );
  nativeSends.forget(command.commandId);
  if (unsent) {
    const draft = [unsent.draft, drafts.draftRef.current]
      .filter((text) => text.trim())
      .join('\n\n');
    drafts.draftRef.current = draft;
    drafts.setDraft(draft);
    drafts.setPastes([...unsent.pastes, ...drafts.pastesRef.current]);
    drafts.setReply(drafts.replyRef.current ?? unsent.reply);
    attachments.attachmentsRef.current = [...unsent.files, ...attachments.attachmentsRef.current];
    attachments.setAttachments(attachments.attachmentsRef.current);
  }
  await drafts.persist(drafts.draftRef.current, drafts.responsesRef.current);
}

/**
 * Keeps a message in the outbox and sends it after the earlier ones. The outbox and the draft it
 * came from change before this returns, so the next message can be written and sent at once.
 * Undefined when the message was not delivered: its row, or the restored draft, says why.
 */
async function sendCommand(
  ctx: ActionExecutionContext,
  command: PendingCommand,
  unsent?: UnsentMessage,
): Promise<NativeSessionSendResult | undefined> {
  const { conn, storageKey, drafts, refs, setError } = ctx;
  const client = conn.client!;
  let issued = false;
  setError('');
  drafts.setPending([...drafts.pendingRef.current, command]);
  // Kept as a value: nothing awaits it until the message's turn comes.
  const saveFailure = drafts.persist(drafts.draftRef.current, drafts.responsesRef.current).then(
    () => undefined,
    (cause: unknown) => ({ cause }),
  );
  try {
    return await deliverCommand(client, storageKey, command, async () => {
      const failed = await saveFailure;
      if (failed) throw failed.cause;
      if (client.connectionGeneration !== conn.generation)
        throw new Error('The connection changed before this message was sent.');
      issued = true;
    });
  } catch (cause) {
    // Left meanwhile: the saved outbox still lists it, to retry when the conversation reopens.
    if (issued || !isShown(ctx)) return undefined;
    setError(errorMessage(cause));
    await restoreUnsentMessage(ctx, command, unsent).catch((failure) =>
      setError(`Cannot save draft: ${errorMessage(failure)}`),
    );
    return undefined;
  } finally {
    if (isShown(ctx)) await refs.refreshRef.current();
  }
}

/** False, with the reason shown, when a new message may not go out on the current connection. */
function canStartSend(ctx: ActionExecutionContext): boolean {
  if (!ctx.conn.client || !ctx.writable || ctx.refs.mutation.current) return false;
  try {
    ctx.assertCurrentControls('current');
    return true;
  } catch (cause) {
    if (isShown(ctx)) ctx.setError(errorMessage(cause));
    return false;
  }
}

async function keepDraft(ctx: ActionExecutionContext, overrideText?: string): Promise<void> {
  if (overrideText?.trim()) return ctx.drafts.restoreOverrideDraft(overrideText);
  await conversationStorage.flush(ctx.storageKey).catch((cause) => {
    if (isShown(ctx)) ctx.setError(`Cannot save draft: ${errorMessage(cause)}`);
  });
}

export async function runComposerSend(
  ctx: ActionExecutionContext,
  delivery?: 'steer',
  overrideText?: string,
  format?: (t: string) => string,
): Promise<void> {
  const { storageKey, target, streaming, drafts, attachments, refs } = ctx;
  if (!canStartSend(ctx)) return keepDraft(ctx, overrideText);
  const { session } = streaming;
  const draft = (overrideText ?? drafts.draftRef.current).trim();
  const unsent: UnsentMessage = {
    draft,
    pastes: drafts.pastesRef.current,
    reply: drafts.replyRef.current,
    files: attachments.attachmentsRef.current,
  };
  if (
    !session ||
    !nativeSendLabel(session.state) ||
    (!draft && !unsent.files.length && !unsent.pastes.length)
  )
    return keepDraft(ctx, overrideText);

  const submit = (refsForSend: Awaited<ReturnType<typeof uploadAttachmentsForSend>>) => {
    const composed = composeComposerMessage({ text: draft, ...unsent });
    const command = createPendingCommand(
      target,
      session.generation,
      composed && format ? format(composed) : composed,
      refsForSend,
      'composer',
      delivery,
    );
    drafts.draftRef.current = '';
    drafts.setDraft('');
    drafts.setPastes([]);
    drafts.setReply(undefined);
    attachments.recordSentAttachmentPreviews(unsent.files);
    attachments.attachmentsRef.current = [];
    attachments.setAttachments([]);
    return sendCommand(ctx, command, unsent);
  };
  if (!unsent.files.length) {
    await submit([]);
    return;
  }

  // Uploads hold the composer: the draft stays there until every file is on the host.
  const outbox = drafts.pendingRef.current;
  const queued = drafts.queuedRef.current;
  const responses = drafts.responsesRef.current;
  let sent: Promise<unknown> | undefined;
  let left = false;
  await ctx.mutate(async () => {
    const uploaded = await uploadAttachmentsForSend(unsent.files, attachments.uploadOneAttachment);
    // The uploads may have outlasted this conversation's screen: the composer is another's now.
    if (refs.currentStorageKey.current !== storageKey) {
      left = true;
      const saved = { draft, pastes: unsent.pastes, outbox, queued, responses };
      return conversationStorage.write(storageKey, JSON.stringify(saved));
    }
    ctx.assertCurrentControls('current');
    sent = submit(uploaded);
  }, 'current');
  if (!sent && !left) await keepDraft(ctx, overrideText);
  await sent;
}

export async function runCardSend(
  ctx: ActionExecutionContext,
  text: string,
): Promise<NativeCardSendOutcome> {
  const { target, streaming } = ctx;
  const { session } = streaming;
  const trimmed = text.trim();
  if (!canStartSend(ctx) || !session || !nativeSendLabel(session.state) || !trimmed)
    return { status: 'failed' };
  const command = createPendingCommand(target, session.generation, trimmed, undefined, 'card');
  const result = await sendCommand(ctx, command);
  if (!result) return { status: 'failed' };
  return result.queued && !result.submitted
    ? { status: 'queued', commandId: result.commandId || command.commandId }
    : { status: 'submitted' };
}

function unconfirmedCommand({ drafts }: ActionExecutionContext, commandId: string) {
  const send = nativeSends.state(commandId);
  if (send && send.phase !== 'failed') return undefined;
  return drafts.pendingRef.current.find((item) => item.commandId === commandId);
}

/** Sends an unconfirmed message again. The host answers a command it already has, never twice. */
export async function retryCommand(ctx: ActionExecutionContext, commandId: string): Promise<void> {
  const command = unconfirmedCommand(ctx, commandId);
  if (!command || !canStartSend(ctx)) return;
  const refresh = () => (isShown(ctx) ? ctx.refs.refreshRef.current() : undefined);
  // The send queue keeps a failure, and the message's row shows it.
  await deliverCommand(ctx.conn.client!, ctx.storageKey, command).then(refresh, refresh);
}

/** Drops an unconfirmed message from this device. The host keeps it if it did arrive. */
export async function dismissCommand(
  ctx: ActionExecutionContext,
  commandId: string,
): Promise<void> {
  const { drafts, setError } = ctx;
  if (!unconfirmedCommand(ctx, commandId)) return;
  drafts.setPending(drafts.pendingRef.current.filter((item) => item.commandId !== commandId));
  nativeSends.forget(commandId);
  await drafts
    .persist(drafts.draftRef.current, drafts.responsesRef.current)
    .catch((cause) => setError(errorMessage(cause)));
}
