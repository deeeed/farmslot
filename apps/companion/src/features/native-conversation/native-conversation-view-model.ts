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
  resolveNativeQueuedFollowUps,
} from '@farmslot/protocol/native-session-models/queued-followups';

import type { CompanionDraftAttachment } from '../../lib/native-attachments';
import { nativeRetryAvailable } from '../../lib/native-conversation';

import {
  type NativeConversationParams,
  NO_COMMANDS,
  NO_REQUESTS,
  type PendingCommand,
} from './native-conversation-controller.types';
import { canStopSession, formatWorkerLabel } from './native-conversation-controller-helpers';
import { nativeConversationError } from './native-conversation-error';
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
  const { sendLabel, receipt, pendingText, canSendInput, canSend } = composerStatus;
  const { session, snapshot, entries, rows, transcript, work } = streaming;
  const implementReady = session && (implementing || (resume.viewModel.implementReady && writable));
  const commands = snapshot?.commands ?? NO_COMMANDS;
  const localCommands = (pending ? [...queued, pending] : queued).map(
    ({ attachmentRefs, ...command }) => ({ ...command, attachments: attachmentRefs }),
  );
  const queuedFollowUps = resolveNativeQueuedFollowUps({
    session,
    localCommand: localCommands,
    receipts: commands,
    events: transcript.events,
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
    queuedAttachments: Object.fromEntries(
      [...queued, ...(pending ? [pending] : [])].map((command) => [
        command.commandId,
        command.attachmentRefs ?? [],
      ]),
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
    pending,
    pendingText,
    pendingAttachments: pending?.attachmentRefs,
    receipt,
    canRetry: nativeRetryAvailable(receipt),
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
      ? nativeImplementableKey(
          session,
          rows,
          snapshot?.pendingRequests,
          Boolean(pending) || queued.length > 0,
        )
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
  snapshot: ReturnType<typeof useNativeConversationStreaming>['snapshot'];
  events: NativeSessionEvent[];
  pending: PendingCommand | undefined;
  attachments: readonly CompanionDraftAttachment[];
  pastes: readonly ComposerPaste[];
  draft: string;
  writable: boolean;
  busy: boolean;
}) {
  const sendLabel = nativeSendLabel(input.session?.state);
  const receipt = input.snapshot?.commands.find(
    (item) => item.commandId === input.pending?.commandId,
  );
  /** The pending message, until the conversation or the queued follow-ups show it. */
  const pendingText =
    input.pending &&
    !isNativeReceiptActivelyQueued(receipt) &&
    !nativeMessageShown(input.events, input.pending.commandId)
      ? input.pending.text
      : undefined;
  const uploadingAttachments = input.attachments.some((item) => item.status === 'uploading');
  const canSendInput = input.writable && !!sendLabel && !input.pending && !input.busy;
  const canSend =
    canSendInput &&
    !uploadingAttachments &&
    (!!input.draft.trim() || input.attachments.length > 0 || input.pastes.length > 0);
  return { sendLabel, receipt, pendingText, canSendInput, canSend };
}
