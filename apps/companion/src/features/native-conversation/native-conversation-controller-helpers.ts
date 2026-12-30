import {
  type InteractiveCardReceipt,
  Methods,
  type NativeChatAttachmentRef,
  type NativeCommandReceipt,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionTargetParams,
  reconcileQueuedCardReceipt,
} from '@farmslot/protocol';
import {
  nativeCommandLockSettled,
  type NativeConversationState,
  nativeHistoryCanAct,
  nativeHistoryCanSend,
  nativeHistoryQuery,
  nativeMessageDropped,
} from '@farmslot/protocol/client-cache';
import {
  formatNativeQueuedTruncatedNotice,
  isNativeReceiptActivelyQueued,
} from '@farmslot/protocol/native-session-models/queued-followups';

import type { CompanionDraftAttachment } from '../../lib/native-attachments';
import type { NativeSessionPrefill } from '../../lib/native-session-prefill';
import {
  nativeWorkerViewControl,
  type NativeWorkerViewSelection,
  type NativeWorkerViewTarget,
  sameNativeWorkerViewBinding,
} from '../../lib/native-worker-target';
import type { NativeWorkspaceTarget } from '../../lib/native-workspace-target';
import { type WorkspaceAccess, workspaceAllowsMethod } from '../../lib/workspace-access';

import type {
  ConnectionState,
  ConversationConnectionContext,
  ConversationSnapshot,
  NativeConversationParams,
  PendingCommand,
} from './native-conversation-controller.types';
import type { useNativeConversationStreaming } from './use-native-conversation-streaming';

export function buildSetupPrefill(
  params: NativeConversationParams,
): NativeSessionPrefill | undefined {
  if (!params.prefillCwd && !params.prefillRunner && !params.prefillModel) return undefined;
  return {
    executionNodeId: params.executionNodeId,
    cwd: params.prefillCwd,
    runner: params.prefillRunner,
    model: params.prefillModel,
  };
}

export function resolveConversationNode(executionNodeId?: string): {
  storedNode: string;
  node: string;
} {
  // Keep existing draft and delivery-record keys while normalizing the execution target.
  const storedNode = executionNodeId ?? 'local';
  const node = storedNode || 'local';
  return { storedNode, node };
}

export function buildWorkerSelection(
  params: NativeConversationParams,
  node: string,
): NativeWorkerViewSelection {
  return {
    runId: params.runId ?? '',
    contextId: params.contextId,
    sessionId: params.sessionId,
    executionNodeId: node,
    leaseId: params.leaseId,
    generation: params.generation,
  };
}

export function buildHistoryQuery(
  sessionId: string | undefined,
  runId: string | undefined,
  node: string,
  worker: NativeWorkerViewTarget | undefined,
  historyOwner: string | undefined,
) {
  if (!sessionId || !historyOwner || (runId && !worker)) return undefined;
  return nativeHistoryQuery(
    {
      sessionId,
      executionNodeId: node,
      ...(worker
        ? {
            worker: {
              runId: worker.runId,
              contextId: worker.contextId,
              generation: worker.binding.generation ?? '',
              leaseId: worker.binding.leaseId,
            },
          }
        : {}),
    },
    historyOwner,
  );
}

export function buildWorkspaceTargets(
  sessionId: string | undefined,
  node: string,
  cwd: string | undefined,
  worker: NativeWorkerViewTarget | undefined,
  access: WorkspaceAccess,
): { workspace?: NativeWorkspaceTarget; turnDiffs?: NativeWorkspaceTarget } {
  if (!sessionId || !cwd) return {};
  const candidate: NativeWorkspaceTarget = {
    sessionId,
    executionNodeId: node,
    cwd,
    ...(worker
      ? {
          worker: {
            runId: worker.runId,
            contextId: worker.contextId,
            generation: worker.binding.generation ?? '',
            leaseId: worker.binding.leaseId,
          },
        }
      : {}),
  };
  const workspace = workspaceAllowsMethod(access, Methods.NATIVE_SESSION_WORKSPACE_READ, candidate)
    ? candidate
    : undefined;
  const turnDiffs =
    workspace && workspaceAllowsMethod(access, Methods.NATIVE_SESSION_TURN_DIFF, workspace)
      ? workspace
      : undefined;
  return { workspace, turnDiffs };
}

export interface ScopedReceiptReconciliation {
  next: Record<string, InteractiveCardReceipt>;
  changed: boolean;
  promoted: Array<[string, InteractiveCardReceipt]>;
  removed: string[];
}

export function reconcileScopedQueuedReceipts(
  source: Record<string, InteractiveCardReceipt>,
  activeScope: string,
  commands: readonly NativeCommandReceipt[],
  events: readonly NativeSessionEvent[],
): ScopedReceiptReconciliation {
  if (!activeScope || activeScope === ':') {
    return { next: source, changed: false, promoted: [], removed: [] };
  }
  const prefix = `${activeScope}:`;
  let changed = false;
  const next: Record<string, InteractiveCardReceipt> = {};
  const promoted: Array<[string, InteractiveCardReceipt]> = [];
  const removed: string[] = [];
  for (const [key, item] of Object.entries(source)) {
    if (item.phase !== 'queued' || !key.startsWith(prefix)) {
      next[key] = item;
      continue;
    }
    const reconciled = reconcileQueuedCardReceipt(item, commands, events);
    if (reconciled !== item) changed = true;
    if (reconciled) {
      next[key] = reconciled;
      if (reconciled.phase === 'submitted') {
        promoted.push([key, reconciled]);
      }
    } else {
      removed.push(key);
    }
  }
  return { next: changed ? next : source, changed, promoted, removed };
}

/** A message for a session: its target, generation and a new command ID. */
/** Names one conversation in keys kept on this device. */
export function nativeSessionScope(
  session: Pick<NativeSessionInfo, 'executionNodeId' | 'id'> | undefined,
): string {
  return `${session?.executionNodeId ?? ''}:${session?.id ?? ''}`;
}

export function createPendingCommand(
  to: NativeSessionTargetParams,
  generation: string,
  text: string,
  attachmentRefs?: NativeChatAttachmentRef[],
  origin: 'composer' | 'card' = 'composer',
  delivery?: 'steer',
): PendingCommand {
  return {
    ...to,
    generation,
    commandId: `mobile-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    text,
    ...(delivery ? { delivery } : {}),
    ...(origin === 'card' ? { origin: 'card' } : {}),
    ...(attachmentRefs?.length
      ? {
          attachments: attachmentRefs.map((ref) => ({ attachmentId: ref.attachmentId })),
          attachmentRefs,
        }
      : {}),
  };
}

export function collectSentAttachmentPreviewPatch(
  attachments: readonly CompanionDraftAttachment[],
): Record<string, string> {
  const previewPatch: Record<string, string> = {};
  for (const item of attachments) {
    if (item.previewUri && !item.previewUri.startsWith('data:')) {
      previewPatch[item.attachmentId] = item.previewUri;
    }
  }
  return previewPatch;
}

export function formatWorkerLabel(
  worker: NativeWorkerViewTarget | undefined,
  snapshot: ReturnType<typeof useNativeConversationStreaming>['snapshot'],
): string | undefined {
  if (!worker) return undefined;
  const suffix = snapshot?.scope?.released || worker.readOnly ? ' · Task history' : '';
  return `${worker.label}${suffix}`;
}

export function canStopSession(
  writable: boolean,
  session: NativeSessionInfo | undefined,
  busy: boolean,
): boolean {
  return (
    writable &&
    !!session?.capabilities.interrupt &&
    ['running', 'waiting'].includes(session.state) &&
    !busy
  );
}

export interface AssertConversationControlsInput {
  conn: ConversationConnectionContext;
  live: Pick<
    ConnectionState,
    'client' | 'status' | 'activeProfileId' | 'principalId' | 'authorityEpoch'
  >;
  observation: NativeConversationState | undefined;
  alive: boolean;
  runId: string | undefined;
  streaming: Pick<
    ReturnType<typeof useNativeConversationStreaming>,
    'historyQuery' | 'snapshot' | 'farmConnection' | 'currentWorker' | 'worker' | 'session'
  >;
}

/** An action refused because the link was down. It stops being true once the link is back. */
export const RECONNECTING_NOTICE =
  'Reconnecting to the gateway. Nothing was sent; try again in a moment.';

/** `history`: "exact" for actions on the snapshot on screen; "current" for a new message. */
export function assertCurrentConversationControls(
  input: AssertConversationControlsInput,
  history: 'exact' | 'current' = 'exact',
): void {
  const { conn, live, observation, alive, runId, streaming } = input;
  if (conn.client && alive && live.client === conn.client && live.status !== 'connected') {
    throw new Error(RECONNECTING_NOTICE);
  }
  const connectionChanged =
    !conn.client ||
    !alive ||
    live.client !== conn.client ||
    conn.client.connectionState !== 'connected' ||
    conn.client.connectionGeneration !== conn.generation ||
    live.activeProfileId !== conn.profile ||
    live.principalId !== conn.principalId ||
    live.authorityEpoch !== conn.authorityEpoch;
  if (connectionChanged) {
    throw new Error('The conversation connection changed. Reopen it before acting.');
  }
  if (
    !streaming.historyQuery ||
    !(history === 'exact'
      ? nativeHistoryCanAct(observation, streaming.snapshot, live.status === 'connected')
      : nativeHistoryCanSend(observation, streaming.snapshot, live.status === 'connected'))
  ) {
    throw new Error('Wait for current conversation history before acting.');
  }
  if (!runId) return;
  if (!streaming.farmConnection?.()) {
    throw new Error('The worker conversation connection changed.');
  }
  const current = streaming.currentWorker();
  if (
    !current ||
    !sameNativeWorkerViewBinding(streaming.worker, current) ||
    !nativeWorkerViewControl(current, streaming.session)
  ) {
    throw new Error('Wait for the current worker conversation before acting.');
  }
}

/** A queued message with another client's latest edit, or the same object when nothing changed. */
function withRemoteEdit(command: PendingCommand, receipt: NativeCommandReceipt): PendingCommand {
  if (receipt.text === undefined) return command;
  const unchanged = receipt.textTruncated
    ? command.text.startsWith(receipt.text)
    : receipt.text === command.text;
  const editedText = unchanged
    ? undefined
    : receipt.textTruncated
      ? `${receipt.text}\n\n[${formatNativeQueuedTruncatedNotice()}]`
      : receipt.text;
  if (editedText === command.editedText) return command;
  const { editedText: _previous, ...original } = command;
  return editedText === undefined ? original : { ...original, editedText };
}

/**
 * Reconciles what this client sent with the host's receipts. A `pending` message moves to `queued`
 * once the host's queue holds it, and each leaves when it settles. `returned`: texts the host
 * dropped unseen, or that never left this client (`unsent`), which go back to the composer (a
 * card's reply does not). Undefined when nothing changed. While `sending`, a returned text waits in
 * the saved lists: the send replaces the draft when its uploads end.
 */
export function reconcileSentCommands(input: {
  pending: PendingCommand[];
  queued: PendingCommand[];
  snapshot: Pick<ConversationSnapshot, 'session' | 'commands' | 'events'>;
  unsent?: (commandId: string) => boolean;
  sending?: boolean;
}): { pending: PendingCommand[]; queued: PendingCommand[]; returned: string[] } | undefined {
  const { pending, queued, snapshot, unsent } = input;
  const returned: string[] = [];
  const nextPending: PendingCommand[] = [];
  const nextQueued: PendingCommand[] = [];
  let changed = false;
  const reconcile = (command: PendingCommand, unchanged: PendingCommand[]) => {
    const receipt = snapshot.commands.find(
      (item) => item.commandId === command.commandId && item.generation === command.generation,
    );
    // Still waiting in the host's queue: nothing in the transcript can settle it yet.
    if (
      receipt &&
      isNativeReceiptActivelyQueued(receipt) &&
      command.generation === snapshot.session.generation
    ) {
      const current = withRemoteEdit(command, receipt);
      if (unchanged === nextPending || current !== command) changed = true;
      nextQueued.push(current);
      return;
    }
    if (nativeCommandLockSettled(command, snapshot.session.generation, receipt, snapshot.events)) {
      changed = true;
      if (
        command.origin !== 'card' &&
        !command.voiceClip &&
        (nativeMessageDropped(receipt) || unsent?.(command.commandId))
      )
        returned.push(command.editedText ?? command.text);
      return;
    }
    unchanged.push(command);
  };
  for (const command of queued) reconcile(command, nextQueued);
  for (const command of pending) reconcile(command, nextPending);
  if (input.sending && returned.length) return;
  return changed ? { pending: nextPending, queued: nextQueued, returned } : undefined;
}
