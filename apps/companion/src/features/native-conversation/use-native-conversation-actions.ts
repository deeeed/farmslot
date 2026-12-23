import { useRef } from 'react';

import {
  Methods,
  type NativeSessionResponse,
  type NativeSessionTargetParams,
} from '@farmslot/protocol';
import { nativeMessageCancelable, nativeSendLabel } from '@farmslot/protocol/client-cache';
import {
  composeComposerMessage,
  type ComposerReplyTarget,
} from '@farmslot/protocol/native-session-models/composer-extras';

import type { CompanionDraftAttachment } from '../../lib/native-attachments';
import type { SavedConversationControls } from '../../lib/native-conversation';

import {
  type AssertControlsFn,
  type ConversationConnectionContext,
  type ConversationSharedRefs,
  conversationStorage,
  errorMessage,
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
import {
  deliverCommand,
  useNativeConversationLifecycle,
} from './use-native-conversation-lifecycle';
import type { useNativeConversationStreaming } from './use-native-conversation-streaming';
import type { useNativeSessionResume } from './use-native-session-resume';
import type { useNativeSessionSetup } from './use-native-session-setup';

interface ActionExecutionContext {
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

/** Puts a message that never left back where it was written, which may no longer be on screen. */
async function restoreUnsentMessage(
  { storageKey, drafts, attachments, refs }: ActionExecutionContext,
  unsent: Required<Pick<SavedConversationControls<PendingCommand>, 'draft' | 'pastes'>> & {
    queued: PendingCommand[];
    responses: string[];
    reply: ComposerReplyTarget | undefined;
    files: CompanionDraftAttachment[];
  },
): Promise<void> {
  const { reply, files, ...saved } = unsent;
  if (refs.currentStorageKey.current !== storageKey) {
    return conversationStorage.write(storageKey, JSON.stringify(saved));
  }
  drafts.pendingRef.current = undefined;
  drafts.draftRef.current = saved.draft;
  drafts.setPastes(saved.pastes);
  attachments.attachmentsRef.current = files;
  if (refs.alive.current) {
    drafts.setPending(undefined);
    drafts.setDraft(saved.draft);
    drafts.setReply(reply);
    attachments.setAttachments(files);
  }
  return drafts.persist(saved.draft, undefined, saved.responses);
}

async function runComposerSend(
  ctx: ActionExecutionContext,
  delivery?: 'steer',
  overrideText?: string,
  format?: (t: string) => string,
): Promise<void> {
  const { conn, storageKey, target, writable, streaming, drafts, attachments, refs, setError } =
    ctx;
  const hasOverride = overrideText !== undefined && overrideText.trim().length > 0;
  if (!conn.client || !writable || refs.mutation.current) {
    if (hasOverride) {
      await drafts.restoreOverrideDraft(overrideText);
    } else {
      await conversationStorage.flush(storageKey).catch((cause) => {
        if (refs.alive.current && refs.currentStorageKey.current === storageKey) {
          setError(`Cannot save draft: ${errorMessage(cause)}`);
        }
      });
    }
    return;
  }
  let overrideResolved = false;
  await ctx.mutate(async () => {
    const trimmed = (overrideText !== undefined ? overrideText : drafts.draftRef.current).trim();
    const currentAttachments = attachments.attachmentsRef.current;
    const pastes = drafts.pastesRef.current;
    const reply = drafts.replyRef.current;
    const session = streaming.session;
    if (
      !session ||
      !nativeSendLabel(session.state) ||
      drafts.pendingRef.current ||
      (!trimmed && !currentAttachments.length && !pastes.length)
    ) {
      if (hasOverride) {
        overrideResolved = true;
        drafts.draftRef.current = overrideText;
        if (refs.alive.current && refs.currentStorageKey.current === storageKey) {
          drafts.setDraft(overrideText);
        }
        await drafts.persist(overrideText, drafts.pendingRef.current, drafts.responsesRef.current);
      }
      return;
    }
    const unsent = {
      draft: trimmed,
      pastes,
      queued: drafts.queuedRef.current,
      responses: drafts.responsesRef.current,
      reply,
      files: currentAttachments,
    };
    const uploadedRefs = await uploadAttachmentsForSend(
      currentAttachments,
      attachments.uploadOneAttachment,
    );
    // The uploads may have outlasted this conversation's screen: the composer is another's now.
    if (refs.currentStorageKey.current !== storageKey) {
      overrideResolved = true;
      return restoreUnsentMessage(ctx, unsent);
    }
    const composed = composeComposerMessage({ text: trimmed, pastes, reply });
    const outbound = composed && format ? format(composed) : composed;
    const command = createPendingCommand(target, session.generation, outbound, uploadedRefs);
    drafts.pendingRef.current = command;
    drafts.setPending(command);
    drafts.draftRef.current = '';
    drafts.setDraft('');
    drafts.setPastes([]);
    drafts.setReply(undefined);
    attachments.recordSentAttachmentPreviews(currentAttachments);
    attachments.attachmentsRef.current = [];
    attachments.setAttachments([]);
    let issued = false;
    try {
      await drafts.persist('', command, drafts.responsesRef.current);
      ctx.assertCurrentControls('current');
      issued = true;
      overrideResolved = true;
      await deliverCommand(conn.client!, command, delivery);
    } catch (cause) {
      // Never sent: the message goes back to the composer instead of waiting on a delivery.
      if (!issued) {
        overrideResolved = true;
        try {
          await restoreUnsentMessage(ctx, unsent);
        } catch (storageFailure) {
          throw new AggregateError([cause, storageFailure], 'Cannot restore the unsent message.');
        }
      }
      throw cause;
    }
  }, 'current');
  if (hasOverride && !overrideResolved) {
    await drafts.restoreOverrideDraft(overrideText);
  }
}

async function runCardSend(
  ctx: ActionExecutionContext,
  text: string,
): Promise<NativeCardSendOutcome> {
  const { conn, target, streaming, drafts, refs } = ctx;
  let outcome: NativeCardSendOutcome = { status: 'failed' };
  await ctx.mutate(async () => {
    const trimmed = text.trim();
    const session = streaming.session;
    if (!session || !nativeSendLabel(session.state) || drafts.pendingRef.current || !trimmed) {
      return;
    }
    const command = createPendingCommand(target, session.generation, trimmed, undefined, 'card');
    drafts.pendingRef.current = command;
    drafts.setPending(command);
    let issued = false;
    try {
      await drafts.persist(drafts.draftRef.current, command, drafts.responsesRef.current);
      ctx.assertCurrentControls('current');
      issued = true;
      const result = await deliverCommand(conn.client!, command);
      outcome =
        result?.queued && !result.submitted
          ? { status: 'queued', commandId: result.commandId || command.commandId }
          : { status: 'submitted' };
    } catch (cause) {
      if (!issued) {
        drafts.pendingRef.current = undefined;
        if (refs.alive.current) drafts.setPending(undefined);
        try {
          await drafts.persist(drafts.draftRef.current, undefined, drafts.responsesRef.current);
        } catch (storageFailure) {
          throw new AggregateError([cause, storageFailure], 'Cannot restore pending state.');
        }
      }
      throw cause;
    }
  }, 'current');
  return outcome;
}

function runSessionRespond(
  ctx: ActionExecutionContext,
  requestId: string,
  response: NativeSessionResponse,
): Promise<void> {
  const { conn, target, streaming, drafts, refs } = ctx;
  return ctx.mutate(async () => {
    const { snapshot, session } = streaming;
    const request = snapshot?.pendingRequests.find((item) => item.request?.id === requestId);
    if (
      !request ||
      request.generation !== session?.generation ||
      drafts.responsesRef.current.includes(requestId) ||
      request.responseState === 'unknown'
    ) {
      return;
    }
    const supported =
      request.type === 'question.requested'
        ? session?.capabilities.questions
        : session?.capabilities.approvals;
    if (!supported) return;
    const answered = [...drafts.responsesRef.current, requestId];
    drafts.responsesRef.current = answered;
    drafts.setResponses(answered);
    let issued = false;
    try {
      await drafts.persist(drafts.draftRef.current, drafts.pendingRef.current, answered);
      ctx.assertCurrentControls();
      issued = true;
      await conn.client!.request(
        Methods.NATIVE_SESSION_RESPOND,
        { ...target, requestId, ...response },
        30_000,
      );
    } catch (cause) {
      if (!issued) {
        const unsent = drafts.responsesRef.current.filter((id) => id !== requestId);
        drafts.responsesRef.current = unsent;
        if (refs.alive.current) drafts.setResponses(unsent);
        try {
          await drafts.persist(drafts.draftRef.current, drafts.pendingRef.current, unsent);
        } catch (storageFailure) {
          throw new AggregateError([cause, storageFailure], 'Cannot restore the unsent answer.');
        }
      }
      throw cause;
    }
  });
}

export interface UseNativeConversationActionsInput {
  conn: ConversationConnectionContext;
  storageKey: string;
  writable: boolean;
  streaming: ReturnType<typeof useNativeConversationStreaming>;
  drafts: ReturnType<typeof useNativeConversationDrafts>;
  attachments: ReturnType<typeof useNativeConversationAttachments>;
  creation: ReturnType<typeof useNativeSessionSetup>;
  resume: ReturnType<typeof useNativeSessionResume>;
  refs: ConversationSharedRefs;
  assertCurrentControls: AssertControlsFn;
  setBusy: (value: boolean) => void;
  setError: (value: string) => void;
}

function runCancelQueued(ctx: ActionExecutionContext, commandId: string) {
  return ctx.mutate(async () => {
    const queued = ctx.streaming.snapshot?.commands.find((item) => item.commandId === commandId);
    const { pendingRef, queuedRef } = ctx.drafts;
    const isLocal = [...queuedRef.current, pendingRef.current].some(
      (item) => item?.commandId === commandId,
    );
    if (
      (!ctx.streaming.session?.workerManaged || isLocal) &&
      nativeMessageCancelable(ctx.streaming.session, queued)
    ) {
      await ctx.conn.client!.request(
        Methods.NATIVE_SESSION_CANCEL,
        { ...ctx.target, commandId },
        30_000,
      );
    }
  });
}

async function runEditQueued(
  ctx: ActionExecutionContext,
  commandId: string,
  text: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!ctx.conn.client || !ctx.writable || ctx.refs.mutation.current) {
    return { ok: false, error: 'Session controls are currently busy.' };
  }
  if (!text.trim()) {
    return { ok: false, error: 'Message cannot be empty.' };
  }
  const { conn, storageKey, target, drafts, refs, assertCurrentControls } = ctx;
  refs.mutation.current = true;
  ctx.setBusy(true);
  try {
    await conversationStorage.transition(storageKey, async () => {
      assertCurrentControls('exact');
      await conn.client!.request(
        Methods.NATIVE_SESSION_EDIT_QUEUED,
        { ...target, commandId, text },
        30_000,
      );
      if (drafts.queuedRef.current.some((item) => item.commandId === commandId)) {
        const updated = drafts.queuedRef.current.map((item) =>
          item.commandId === commandId ? { ...item, text, editedText: undefined } : item,
        );
        drafts.queuedRef.current = updated;
        if (refs.alive.current) drafts.setQueued(updated);
        await drafts.persist(
          drafts.draftRef.current,
          drafts.pendingRef.current,
          drafts.responsesRef.current,
        );
      }
    });
    return { ok: true };
  } catch (cause) {
    return { ok: false, error: errorMessage(cause) };
  } finally {
    refs.mutation.current = false;
    if (refs.alive.current) ctx.setBusy(false);
    if (refs.alive.current && refs.currentStorageKey.current === storageKey) {
      await refs.refreshRef.current();
    }
  }
}

function runSteerAllQueued(ctx: ActionExecutionContext, commandIds?: readonly string[]) {
  return ctx.mutate(async () => {
    if (
      ctx.streaming.session?.workerManaged ||
      !ctx.streaming.session?.capabilities.steerAllQueued
    ) {
      return;
    }
    await ctx.conn.client!.request(
      Methods.NATIVE_SESSION_STEER_ALL_QUEUED,
      {
        ...ctx.target,
        ...(commandIds?.length ? { commandIds: [...commandIds] } : {}),
      },
      30_000,
    );
  });
}

export function useNativeConversationActions(input: UseNativeConversationActionsInput) {
  const {
    conn,
    storageKey,
    writable,
    streaming,
    drafts,
    attachments,
    creation,
    resume,
    refs,
    assertCurrentControls,
    setBusy,
    setError,
  } = input;

  const mutate: MutateFn = async (action, history = 'exact') => {
    if (!conn.client || !writable || refs.mutation.current) return;
    refs.mutation.current = true;
    setBusy(true);
    setError('');
    try {
      await conversationStorage.transition(storageKey, async () => {
        assertCurrentControls(history);
        await action();
      });
    } catch (cause) {
      if (refs.alive.current && refs.currentStorageKey.current === storageKey) {
        setError(errorMessage(cause));
      }
    } finally {
      refs.mutation.current = false;
      // Every conversation shown here shares the busy state, whichever one this began in.
      if (refs.alive.current) setBusy(false);
      if (refs.alive.current && refs.currentStorageKey.current === storageKey) {
        await refs.refreshRef.current();
      }
    }
  };

  const ctx: ActionExecutionContext = {
    conn,
    storageKey,
    target: streaming.target,
    writable,
    streaming,
    drafts,
    attachments,
    refs,
    assertCurrentControls,
    mutate,
    setBusy,
    setError,
  };

  /** `steer`: the message joins the running turn when the host can take it there. */
  const send = (delivery?: 'steer', overrideText?: string, format?: (t: string) => string) =>
    runComposerSend(ctx, delivery, overrideText, format);
  const sendText = (text: string) => runCardSend(ctx, text);
  const sendTextRef = useRef(sendText);
  sendTextRef.current = sendText;

  const retry = () =>
    mutate(async () => {
      const command = drafts.pendingRef.current;
      const session = streaming.session;
      if (!command || !session || command.generation !== session.generation) return;
      await drafts.persist(drafts.draftRef.current, command, drafts.responsesRef.current);
      assertCurrentControls('current');
      await deliverCommand(conn.client!, command);
    }, 'current');

  const respond = (requestId: string, response: NativeSessionResponse) =>
    runSessionRespond(ctx, requestId, response);

  /** Removes a queued message from the host; reconciling its receipt restores local draft text. */
  const cancelQueued = (commandId: string) => runCancelQueued(ctx, commandId);

  /** Updates an actively queued message's text in place on the host. */
  const editQueued = (commandId: string, text: string) => runEditQueued(ctx, commandId, text);

  /** Coalesces all queued follow-ups in FIFO order and steers them together. */
  const steerAllQueued = (commandIds?: readonly string[]) => runSteerAllQueued(ctx, commandIds);

  const stop = () =>
    mutate(async () => {
      if (streaming.session?.capabilities.interrupt) {
        await conn.client!.request(Methods.NATIVE_SESSION_INTERRUPT, streaming.target, 30_000);
      }
    });

  const lifecycle = useNativeConversationLifecycle({
    conn,
    creation,
    resume,
    drafts,
    refs,
    setError,
  });

  return {
    ...lifecycle,
    send,
    sendText,
    sendTextRef,
    retry,
    cancelQueued,
    editQueued,
    steerAllQueued,
    respond,
    stop,
  };
}
