import type {
  NativeCommandReceipt,
  NativeSessionEvent,
  NativeSessionInfo,
} from '@farmslot/protocol';
import {
  buildNativeHistoryWindowSummary,
  nativeConversationOmissionNotice,
  nativeImplementableKey,
  nativeMessageShown,
  nativeSendLabel,
  nativeSessionSupportsSteer,
  nativeSteerAvailable,
} from '@farmslot/protocol/client-cache';
import type { ComposerPaste } from '@farmslot/protocol/native-session-models/composer-extras';
import {
  isNativeReceiptActivelyQueued,
  resolveNativeOutbox,
  resolveNativeQueuedFollowUps,
} from '@farmslot/protocol/native-session-models/queued-followups';

import type { CompanionDraftAttachment } from '../../lib/native-attachments';

import {
  type NativeConversationParams,
  NO_COMMANDS,
  NO_REQUESTS,
  type PendingCommand,
} from './native-conversation-controller.types';
import { canStopSession, formatWorkerLabel } from './native-conversation-controller-helpers';
import { nativeConversationError } from './native-conversation-error';
import { nativeSends } from './native-conversation-outbox';
import type { useNativeConversationAttachments } from './use-native-conversation-attachments';
import type { useNativeConversationCards } from './use-native-conversation-cards';
import type { useNativeConversationDrafts } from './use-native-conversation-drafts';
import type { useNativeConversationStreaming } from './use-native-conversation-streaming';
import type { useNativeSessionResume } from './use-native-session-resume';
import type { useNativeSessionSetup } from './use-native-session-setup';

export interface BuildViewModelInput {
  params: NativeConversationParams;
  focused: boolean;
  heldConnected: boolean;
  creation: ReturnType<typeof useNativeSessionSetup>;
  resume: ReturnType<typeof useNativeSessionResume>;
  streaming: ReturnType<typeof useNativeConversationStreaming>;
  drafts: Pick<
    ReturnType<typeof useNativeConversationDrafts>,
    'draft' | 'pending' | 'queued' | 'responses' | 'pastes' | 'reply' | 'ready'
  >;
  attachments: Pick<
    ReturnType<typeof useNativeConversationAttachments>,
    'attachments' | 'sentAttachmentPreviews'
  >;
  cards: Pick<ReturnType<typeof useNativeConversationCards>, 'cardReceipts'>;
  error: string;
  busy: boolean;
  implementing: boolean;
  writable: boolean;
  composerStatus: {
    sendLabel: string | undefined;
    /** The sent message the host has and the conversation does not show yet. */
    pendingMessage: PendingCommand | undefined;
    receipt: NativeCommandReceipt | undefined;
    pendingText: string | undefined;
    canSendInput: boolean;
    canSend: boolean;
  };
}

export function buildConversationViewModel(input: BuildViewModelInput) {
  const {
    params,
    focused,
    heldConnected,
    creation,
    resume,
    streaming,
    drafts,
    attachments,
    cards,
    error,
    busy,
    implementing,
    writable,
    composerStatus,
  } = input;
  const { draft, pending, queued, responses, pastes, reply, ready } = drafts;
  const { sendLabel, pendingMessage, receipt, pendingText, canSendInput, canSend } = composerStatus;
  const { session, snapshot, entries, rows, transcript, work } = streaming;
  const implementReady = session && (implementing || (resume.viewModel.implementReady && writable));
  const commands = snapshot?.commands ?? NO_COMMANDS;
  const localCommands = [...queued, ...pending].map(({ attachmentRefs, ...command }) => ({
    ...command,
    attachments: attachmentRefs,
  }));
  const queuedFollowUps = resolveNativeQueuedFollowUps({
    session,
    localCommand: localCommands,
    receipts: commands,
    events: transcript.events,
  });
  const outbox = resolveNativeOutbox({
    session,
    commands: localCommands.slice(queued.length),
    receipts: commands,
    events: transcript.events,
    sends: nativeSends,
  });
  return {
    sessions: streaming.sessions,
    unavailable: streaming.unavailable,
    creation: creation.viewModel,
    resume: resume.viewModel,
    session,
    entries,
    rows,
    events: transcript.events,
    commands,
    /** Messages this device sent or queued that the host has not confirmed yet. */
    localCommands,
    queuedFollowUps,
    /** Messages still on their way to the host; each unconfirmed one has its own Retry. */
    outbox,
    queuedAttachments: Object.fromEntries(
      [...queued, ...pending].map((command) => [command.commandId, command.attachmentRefs ?? []]),
    ),
    work,
    workspace: streaming.workspace,
    turnDiffs: streaming.turnDiffs,
    requests: snapshot?.pendingRequests ?? NO_REQUESTS,
    responses,
    cardReceipts: cards.cardReceipts,
    draft,
    /** Large pasted texts and the message replied to: both go out with the next message. */
    pastes,
    reply,
    attachments: attachments.attachments,
    multimodal: streaming.multimodal,
    sentAttachmentPreviews: attachments.sentAttachmentPreviews,
    pending: pendingMessage,
    pendingText,
    pendingAttachments: pendingMessage?.attachmentRefs,
    receipt,
    error: nativeConversationError(
      {
        action: error,
        read: streaming.pollError,
        creation: creation.viewModel.error,
        resume: resume.viewModel.error,
      },
      heldConnected,
      streaming.allowed,
    ),
    busy,
    focused,
    ready,
    connected: heldConnected,
    writable,
    canSendInput,
    canSend,
    canSteer: canSend && nativeSteerAvailable(session, snapshot?.pendingRequests),
    /** The proposal Implement is offered on, while a new session can start. */
    implementKey: implementReady
      ? nativeImplementableKey(session, rows, snapshot?.pendingRequests, localCommands.length > 0)
      : undefined,
    implementing,
    steerable: nativeSessionSupportsSteer(session),
    sendLabel: sendLabel ?? 'Send',
    canStop: canStopSession(writable, session, busy),
    workerLabel: formatWorkerLabel(streaming.worker, snapshot),
    historyObservation: streaming.historyObservation,
    historyWindow: snapshot && buildNativeHistoryWindowSummary(streaming.historyObservation),
    historyNotice: snapshot
      ? (streaming.historyObservation.omittedError ??
        nativeConversationOmissionNotice(streaming.historyObservation))
      : '',
    inventoryObservation: streaming.inventoryObservation,
    runObservation: params.runId ? streaming.runObservation : undefined,
    runProgress: streaming.runProgress,
    runProgressError: streaming.runProgressError,
    runProgressStale: streaming.runProgressStale,
  };
}

export function deriveComposerStatus(input: {
  session: NativeSessionInfo | undefined;
  snapshot: { commands: readonly NativeCommandReceipt[] } | undefined;
  events: NativeSessionEvent[];
  pending: readonly PendingCommand[];
  attachments: readonly CompanionDraftAttachment[];
  pastes: readonly ComposerPaste[];
  draft: string;
  writable: boolean;
  busy: boolean;
}) {
  const sendLabel = nativeSendLabel(input.session?.state);
  const receiptOf = (command: PendingCommand | undefined) =>
    input.snapshot?.commands.find((item) => item.commandId === command?.commandId);
  // Until the host reports a message, the queued strip lists it as sending.
  const pendingMessage = input.pending.find((command) => {
    const received = receiptOf(command);
    return (
      received &&
      !isNativeReceiptActivelyQueued(received) &&
      !nativeMessageShown(input.events, command.commandId)
    );
  });
  const uploadingAttachments = input.attachments.some((item) => item.status === 'uploading');
  const canSendInput = input.writable && !!sendLabel && !input.busy;
  const canSend =
    canSendInput &&
    !uploadingAttachments &&
    (!!input.draft.trim() || input.attachments.length > 0 || input.pastes.length > 0);
  return {
    sendLabel,
    pendingMessage,
    receipt: receiptOf(pendingMessage),
    pendingText: pendingMessage?.text,
    canSendInput,
    canSend,
  };
}
