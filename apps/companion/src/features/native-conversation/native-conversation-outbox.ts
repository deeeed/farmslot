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

import type { CompanionDraftAttachment } from '../../lib/native-attachments';
import { getResourceCache } from '../../lib/resource-cache';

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
import { nativeSends } from './native-conversation-sends';
import {
  uploadAttachmentsForSend,
  type useNativeConversationAttachments,
} from './use-native-conversation-attachments';
import type { useNativeConversationDrafts } from './use-native-conversation-drafts';
import type { useNativeConversationStreaming } from './use-native-conversation-streaming';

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
    voiceClip: _voiceClip,
    ...request
  } = command;
  return nativeSends.run(
    storageKey,
    command.commandId,
    () => client.request<NativeSessionSendResult>(Methods.NATIVE_SESSION_SEND, request, 30_000),
    ready,
  );
}

export const isShown = ({ refs, storageKey }: ActionExecutionContext) =>
  refs.alive.current && refs.currentStorageKey.current === storageKey;

/** Queued here with no request out yet, by command, and the connection each was meant for. */
const waiting = new Map<string, { connection: number | undefined; unsent?: UnsentMessage }>();

/** Why a message queued earlier must not go out now. */
function staleReason({ conn, streaming }: ActionExecutionContext, command: PendingCommand) {
  if (conn.client?.connectionGeneration !== conn.generation)
    return 'The connection changed before this message was sent.';
  const current =
    streaming.historyTarget &&
    getResourceCache()?.conversations?.read(streaming.historyTarget)?.data?.session;
  return current && current.generation !== command.generation
    ? 'The session restarted before this message was sent.'
    : undefined;
}

/**
 * Puts a message that never left back in the composer, before what was typed since. What made it
 * stale also holds for the ones waiting behind it: they return together, in the order written.
 */
async function restoreUnsentMessages(
  ctx: ActionExecutionContext,
  command: PendingCommand,
): Promise<void> {
  const { conn, drafts, attachments } = ctx;
  const stale = Boolean(staleReason(ctx, command));
  const returned = drafts.pendingRef.current.filter(
    (item) =>
      item.commandId === command.commandId ||
      (stale &&
        item.generation === command.generation &&
        nativeSends.unsent(item.commandId) &&
        waiting.get(item.commandId)?.connection === conn.generation),
  );
  drafts.setPending(drafts.pendingRef.current.filter((item) => !returned.includes(item)));
  const messages = returned.flatMap((item) => waiting.get(item.commandId)?.unsent ?? []);
  for (const { commandId } of returned) nativeSends.forget(commandId);
  if (messages.length) {
    const draft = [...messages.map((message) => message.draft), drafts.draftRef.current]
      .filter((text) => text.trim())
      .join('\n\n');
    drafts.draftRef.current = draft;
    drafts.setDraft(draft);
    drafts.setPastes([
      ...messages.flatMap((message) => message.pastes),
      ...drafts.pastesRef.current,
    ]);
    drafts.setReply(drafts.replyRef.current ?? messages.find((message) => message.reply)?.reply);
    attachments.attachmentsRef.current = [
      ...messages.flatMap((message) => message.files),
      ...attachments.attachmentsRef.current,
    ];
    attachments.setAttachments(attachments.attachmentsRef.current);
  }
  await drafts.persist(drafts.draftRef.current, drafts.responsesRef.current);
}

/**
 * Keeps a message in the outbox and sends it after the earlier ones. The outbox and the draft it
 * came from change before this returns, so the next message can be written and sent at once.
 * Undefined when the message was not delivered: its row, or the restored draft, says why.
 */
export async function sendCommand(
  ctx: ActionExecutionContext,
  command: PendingCommand,
  unsent?: UnsentMessage,
): Promise<NativeSessionSendResult | undefined> {
  const { conn, storageKey, drafts, refs, setError } = ctx;
  setError('');
  waiting.set(command.commandId, { connection: conn.generation, unsent });
  drafts.setPending([...drafts.pendingRef.current, command]);
  // Kept as a value: nothing awaits it until the message's turn comes.
  const saveFailure = drafts.persist(drafts.draftRef.current, drafts.responsesRef.current).then(
    () => undefined,
    (cause: unknown) => ({ cause }),
  );
  try {
    return await deliverCommand(conn.client!, storageKey, command, async () => {
      const failed = await saveFailure;
      if (failed) throw failed.cause;
      const stale = staleReason(ctx, command);
      if (stale) throw new Error(stale);
    });
  } catch (cause) {
    // Left meanwhile: the saved outbox still lists it, to retry when the conversation reopens.
    if (!nativeSends.unsent(command.commandId) || !isShown(ctx)) return undefined;
    setError(errorMessage(cause));
    await restoreUnsentMessages(ctx, command).catch((failure) =>
      setError(`Cannot save draft: ${errorMessage(failure)}`),
    );
    return undefined;
  } finally {
    waiting.delete(command.commandId);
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

const hostHas = (result: NativeSessionSendResult | undefined) =>
  result !== undefined && result.state !== 'failed';

/** True once the host has the message. Until then its text is in the saved outbox or the draft. */
export async function runComposerSend(
  ctx: ActionExecutionContext,
  delivery?: 'steer',
  overrideText?: string,
  format?: (t: string) => string,
): Promise<boolean> {
  const { storageKey, target, streaming, drafts, attachments, refs } = ctx;
  if (!canStartSend(ctx)) {
    await keepDraft(ctx, overrideText);
    return false;
  }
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
  ) {
    await keepDraft(ctx, overrideText);
    return false;
  }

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
    return hostHas(await submit([]));
  }

  // Uploads hold the composer: the draft stays there until every file is on the host.
  const outbox = drafts.pendingRef.current;
  const queued = drafts.queuedRef.current;
  const responses = drafts.responsesRef.current;
  let sent: ReturnType<typeof submit> | undefined;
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
  return hostHas(await sent);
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
  // Unconfirmed: the reply may have arrived, and its Retry sends the same one. The card waits on it.
  if (!result)
    return nativeSends.state(command.commandId)?.phase === 'failed'
      ? { status: 'queued', commandId: command.commandId }
      : { status: 'failed' };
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
  const command = unconfirmedCommand(ctx, commandId);
  if (!command) return;
  drafts.setPending(drafts.pendingRef.current.filter((item) => item.commandId !== commandId));
  nativeSends.forget(commandId);
  ctx.refs.reopenCardsRef.current([command]);
  await drafts
    .persist(drafts.draftRef.current, drafts.responsesRef.current)
    .catch((cause) => setError(errorMessage(cause)));
}
