import { useRef } from 'react';

import { Methods, type NativeSessionResponse } from '@farmslot/protocol';
import { nativeMessageCancelable } from '@farmslot/protocol/client-cache';

import type { VoiceClip, VoiceClipHeldDraft } from '../voice-clips/voice-clip';

import {
  type AssertControlsFn,
  type ConversationConnectionContext,
  type ConversationSharedRefs,
  conversationStorage,
  errorMessage,
  type MutateFn,
} from './native-conversation-controller.types';
import {
  type ActionExecutionContext,
  dismissCommand,
  retryCommand,
  runCardSend,
  runComposerSend,
} from './native-conversation-outbox';
import {
  addToDraft,
  clearHeldDraft,
  holdComposer,
  leaveOutboxes,
  restoreComposer,
  runVoiceSend,
  saveDraft,
} from './native-conversation-voice';
import type { useNativeConversationAttachments } from './use-native-conversation-attachments';
import type { useNativeConversationDrafts } from './use-native-conversation-drafts';
import { useNativeConversationLifecycle } from './use-native-conversation-lifecycle';
import type { useNativeConversationStreaming } from './use-native-conversation-streaming';
import type { useNativeSessionResume } from './use-native-session-resume';
import type { useNativeSessionSetup } from './use-native-session-setup';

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
      await drafts.persist(drafts.draftRef.current, answered);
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
          await drafts.persist(drafts.draftRef.current, unsent);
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
    const isLocal = [...queuedRef.current, ...pendingRef.current].some(
      (item) => item.commandId === commandId,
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
        await drafts.persist(drafts.draftRef.current, drafts.responsesRef.current);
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
  /** Sends a transcribed recording; the composer keeps what is being typed. */
  const sendVoice = (clip: VoiceClip) => runVoiceSend(ctx, clip);
  const addVoiceText = (clip: VoiceClip) => addToDraft(ctx, clip);
  const saveVoiceText = () => saveDraft(ctx);
  const dropVoiceCommand = ({ commandId, outboxKeys }: VoiceClip) =>
    leaveOutboxes(ctx, commandId, outboxKeys);
  const voiceOutboxKey = () => storageKey;
  const holdForVoice = () => holdComposer(ctx);
  const restoreFromVoice = (held: VoiceClipHeldDraft) => restoreComposer(ctx, held);
  const sendText = (text: string) => runCardSend(ctx, text);
  const sendTextRef = useRef(sendText);
  sendTextRef.current = sendText;

  const retry = (commandId: string) => retryCommand(ctx, commandId);
  const dismiss = (commandId: string) => dismissCommand(ctx, commandId);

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
    sendVoice,
    holdForVoice,
    restoreFromVoice,
    addVoiceText,
    saveVoiceText,
    dropVoiceCommand,
    voiceOutboxKey,
    clearHeldDraft,
    sendText,
    sendTextRef,
    retry,
    dismiss,
    cancelQueued,
    editQueued,
    steerAllQueued,
    respond,
    stop,
  };
}
