import {
  type NativeChatAttachmentInput,
  type NativeCommandReceipt,
  nativeMultimodalCapabilities,
  type NativeSessionAttachmentReadResult,
  type NativeSessionAttachmentUploadResult,
  type NativeSessionResponse,
  type NativeSessionSendResult,
} from '@farmslot/protocol';
import { isNativeReceiptActivelyQueued } from '@farmslot/protocol/native-session-models/queued-followups';

import { type NativeAttachmentPiece, readStagedAttachment } from '../attachment-read.js';
import {
  type NativeAttachmentChunkPayload,
  toPublicAttachmentRefs,
  validateNativeAttachmentChunk,
} from '../attachments.js';
import { NATIVE_CHECKPOINT_WAIT_MS } from '../checkpoint.js';
import { resolveBundledSkill } from '../commands.js';
import type { NativeAdapterAttachment } from '../types.js';

import { assertAccountCurrent, assertAdmissionOpen } from './admission.js';
import { checkpointBefore, finishTurnChanges } from './checkpoints.js';
import { sameCommandInput, toPublicCommandReceipt } from './command-receipts.js';
import { appendSessionEvent } from './events.js';
import { persistRecord } from './journal.js';
import { ownedRecord } from './process-liveness.js';
import { restoredFilesNote } from './restore-record.js';
import type { ManagerState, SessionRecord, StoredCommand } from './types.js';
import { assertWorkerLease } from './worker-lifecycle.js';

export function uploadSessionAttachment(
  state: ManagerState,
  owner: string,
  id: string,
  payload: NativeAttachmentChunkPayload,
): NativeSessionAttachmentUploadResult {
  const record = ownedRecord(state, owner, id);
  assertAccountCurrent(record);
  if (['closing', 'closed', 'failed'].includes(record.info.state))
    throw new Error('Native session cannot accept attachments in its current state');
  const multimodal = nativeMultimodalCapabilities(
    record.info.runner,
    record.info.observedModel ?? record.info.model,
    record.info.capabilities,
  );
  if (!multimodal.supported) {
    throw new Error(
      multimodal.reason ?? `Runner "${record.info.runner}" does not support multimodal attachments`,
    );
  }
  const validated = validateNativeAttachmentChunk(payload);
  if (!multimodal.kinds.includes(validated.kind)) {
    throw new Error(
      `Session ${record.info.runner}${record.info.model ? ` (${record.info.model})` : ''} does not support ${validated.kind} attachments`,
    );
  }
  return state.attachments.uploadChunk(record.info.id, payload);
}

export function resolveTurnAttachments(
  state: ManagerState,
  record: SessionRecord,
  inputs?: NativeChatAttachmentInput[],
): NativeAdapterAttachment[] | undefined {
  if (!inputs?.length) return undefined;
  const multimodal = nativeMultimodalCapabilities(
    record.info.runner,
    record.info.observedModel ?? record.info.model,
    record.info.capabilities,
  );
  if (!multimodal.supported) {
    throw new Error(
      multimodal.reason ?? `Runner "${record.info.runner}" does not support multimodal attachments`,
    );
  }
  const resolved = state.attachments.resolveForSend(record.info.id, inputs);
  for (const attachment of resolved) {
    if (!multimodal.kinds.includes(attachment.kind)) {
      throw new Error(
        `Session ${record.info.runner}${record.info.model ? ` (${record.info.model})` : ''} does not support ${attachment.kind} attachments`,
      );
    }
  }
  return resolved;
}

/** A queued command's attachments: the input as sent, and what each one is for its receipt. */
export function queuedAttachments(
  inputs?: NativeChatAttachmentInput[],
  resolved?: NativeAdapterAttachment[],
): Pick<StoredCommand, 'attachments' | 'attachmentRefs'> {
  const refs = toPublicAttachmentRefs(resolved)?.map(({ sha256: _sha256, ...ref }) => ref);
  return {
    ...(inputs ? { attachments: inputs } : {}),
    ...(refs ? { attachmentRefs: refs } : {}),
  };
}

/**
 * One piece of a file the owner's session still holds staged. A worker session passes from task to
 * task, so there only the current task reads, and only files of its messages still waiting.
 */
export function readSessionAttachment(
  state: ManagerState,
  owner: string,
  id: string,
  piece: NativeAttachmentPiece,
): NativeSessionAttachmentReadResult {
  const { info, commands } = ownedRecord(state, owner, id);
  const { attachmentId, worker } = piece;
  if (info.workerManaged) {
    if (!worker) throw new Error('A worker attachment is read through its pinned run context');
    assertWorkerLease(state, owner, id, worker.generation, worker.leaseId);
    const waiting = [...commands.queuedValues()].some(
      (command) =>
        command.leaseId === worker.leaseId &&
        isNativeReceiptActivelyQueued(command) &&
        command.attachments?.some((each) => each.attachmentId === attachmentId),
    );
    if (!waiting) throw new Error(`Attachment ${attachmentId} is on no waiting message`);
  }
  return readStagedAttachment(state.attachments, info.id, piece);
}

export function assertCompactionReady(record: SessionRecord): void {
  if (
    record.compacting ||
    record.info.contextCompactions?.some((row) => ['pending', 'unconfirmed'].includes(row.status))
  )
    throw new Error('Context compaction is unconfirmed; task input remains fenced');
}

export async function sendSessionInput(
  state: ManagerState,
  owner: string,
  id: string,
  commandId: string,
  text: string,
  attachments?: NativeChatAttachmentInput[],
): Promise<NativeSessionSendResult> {
  const record = ownedRecord(state, owner, id);
  assertAccountCurrent(record);
  const normalizedAttachments = attachments?.length ? attachments : undefined;
  const existing = record.commands.get(commandId);
  if (existing) {
    if (!sameCommandInput(existing, text, normalizedAttachments))
      throw new Error('Command ID already has different text');
    return {
      submitted: existing.submitted,
      accepted: existing.accepted,
      state: existing.state,
      commandId,
      ...(existing.queued ? { queued: true } : {}),
      ...(existing.steered ? { steered: true } : {}),
    };
  }
  // A fenced host takes no new input; a replay of a command it already has is answered above.
  assertAdmissionOpen(state);
  assertCompactionReady(record);
  if (!record.adapter || ['starting', 'closing', 'closed', 'failed'].includes(record.info.state))
    throw new Error('Native session cannot accept input in its current state');
  const resolvedAttachments = resolveTurnAttachments(state, record, normalizedAttachments);
  if (
    record.info.state !== 'idle' ||
    record.sending ||
    [...record.commands.values()].some(
      (command) =>
        command.generation === record.info.generation &&
        ['pending', 'unknown', 'accepted'].includes(command.state),
    )
  ) {
    const queued: StoredCommand = {
      text,
      ...queuedAttachments(normalizedAttachments, resolvedAttachments),
      commandId,
      generation: record.info.generation,
      state: 'pending',
      queued: true,
      submitted: false,
      accepted: false,
      leaseId: record.info.workerLeaseId,
      queuedAt: new Date().toISOString(),
    };
    record.commands.set(commandId, queued);
    persistRecord(state, record);
    return { commandId, queued: true, state: 'pending', submitted: false, accepted: false };
  }
  return submitCommand(
    state,
    record,
    {
      text,
      ...(normalizedAttachments ? { attachments: normalizedAttachments } : {}),
      commandId,
      generation: record.info.generation,
      state: 'unknown',
      submitted: true,
      accepted: false,
      leaseId: record.info.workerLeaseId,
    },
    resolvedAttachments,
  );
}

export async function submitCommand(
  state: ManagerState,
  record: SessionRecord,
  command: StoredCommand,
  preResolvedAttachments?: NativeAdapterAttachment[],
): Promise<NativeSessionSendResult> {
  // Resolve and validate staged attachments BEFORE reserving the command so local
  // attachment errors never leave an unconfirmed 'unknown' command receipt.
  const resolvedAttachments =
    preResolvedAttachments ?? resolveTurnAttachments(state, record, command.attachments);
  const publicAttachments = toPublicAttachmentRefs(resolvedAttachments);
  record.sending = true;
  record.info.state = 'waiting';
  const { text, commandId } = command;
  command.queued = false;
  command.state = 'unknown';
  command.submitted = true;
  record.commands.set(commandId, command);
  try {
    // The previous turn's changes come first, and nothing this turn writes can reach them.
    const deadline = Date.now() + NATIVE_CHECKPOINT_WAIT_MS;
    if (record.turnEnd) await finishTurnChanges(record, deadline);
    // A crash after this durable reservation must never trigger a resend.
    appendSessionEvent(state, record, {
      type: 'command.submitted',
      commandId,
      text,
      ...(publicAttachments ? { attachments: publicAttachments } : {}),
    });
    await checkpointBefore(state, record, commandId, deadline);
    const input = resolveBundledSkill(text, record.discoveredSkills);
    // A slash command must come first in its message, so the note waits for the one after it.
    const note = input.startsWith('/') ? undefined : restoredFilesNote(record);
    await record.adapter!.send(note ? note + input : input, commandId, resolvedAttachments);
    if (note) {
      delete record.fileRestore;
      persistRecord(state, record);
    }
    return {
      submitted: command.submitted,
      accepted: command.accepted,
      state: command.state,
      commandId,
    };
  } catch (error) {
    persistRecord(state, record);
    throw error;
  } finally {
    record.sending = false;
    scheduleQueuedInput(state, record);
  }
}

/**
 * Removes a command still waiting in the queue. Synchronous, like the queue's pick and the first
 * step of `submitCommand`: the event loop lets exactly one of removal and submission win.
 */
export function cancelSessionCommand(
  state: ManagerState,
  owner: string,
  id: string,
  commandId: string,
): NativeCommandReceipt {
  const record = ownedRecord(state, owner, id);
  const command = record.commands.get(commandId);
  if (!command) throw new Error('Native command is unknown to this session');
  if (command.outcome !== 'cancelled') {
    if (!command.queued || command.submitted)
      throw new Error('Native command is no longer queued: it was submitted or has settled');
    if (
      command.generation !== record.info.generation ||
      command.leaseId !== record.info.workerLeaseId
    )
      throw new Error('Queued input belongs to a different generation or worker lease');
    const { state: previousState } = command;
    command.queued = false;
    command.state = 'failed';
    command.outcome = 'cancelled';
    try {
      // Durable before the reply: a lost reply still leaves the message removed, never sent.
      persistRecord(state, record);
    } catch (error) {
      // Not durable, so not removed: a host restart would still submit it. A retry persists.
      command.queued = true;
      command.state = previousState;
      delete command.outcome;
      throw error;
    }
  }
  return toPublicCommandReceipt(command);
}

export function scheduleQueuedInput(state: ManagerState, record: SessionRecord): void {
  queueMicrotask(() => {
    if (
      state.sessions.get(record.info.id) !== record ||
      !record.adapter ||
      record.info.state !== 'idle' ||
      record.sending ||
      record.pendingRequests.size
    )
      return;
    if (
      [...record.commands.values()].some(
        (command) =>
          command.generation === record.info.generation &&
          !command.queued &&
          ['unknown', 'pending', 'accepted'].includes(command.state),
      )
    )
      return;
    const queuedCommands = [...record.commands.values()].filter(
      (command) => command.queued && command.generation === record.info.generation,
    );
    // Interrupt-backed steered commands jump ahead of ordinary queued follow-ups (FIFO within each).
    const next = queuedCommands.find((command) => command.steered) ?? queuedCommands[0];
    if (!next) return;
    let resolvedAttachments: NativeAdapterAttachment[] | undefined;
    try {
      assertAccountCurrent(record);
      if (next.leaseId !== record.info.workerLeaseId)
        throw new Error('Queued input belongs to a different worker lease');
      resolvedAttachments = resolveTurnAttachments(state, record, next.attachments);
    } catch (error) {
      next.queued = false;
      next.state = 'failed';
      appendSessionEvent(state, record, {
        type: 'error',
        commandId: next.commandId,
        text: (error as Error).message,
      });
      return;
    }
    void submitCommand(state, record, next, resolvedAttachments).catch((error) => {
      // Delivery was reserved before touching stdin. Retain uncertainty and
      // expose the failure instead of retrying input that may have been sent.
      appendSessionEvent(state, record, {
        type: 'error',
        commandId: next.commandId,
        text: `Queued input delivery failed: ${(error as Error).message}`,
      });
    });
  });
}

export async function respondToRequest(
  state: ManagerState,
  owner: string,
  id: string,
  requestId: string,
  response: NativeSessionResponse,
): Promise<void> {
  const record = ownedRecord(state, owner, id);
  assertAccountCurrent(record);
  const pending = record.pendingRequests.get(requestId);
  if (!record.adapter || !pending || pending.generation !== record.info.generation)
    throw new Error('Native request is stale or belongs to another session');
  if (
    pending.type === 'question.requested'
      ? !response.answers || !!response.decision
      : !response.decision || !!response.answers
  )
    throw new Error('Response does not match the pending interaction');
  if (pending.responseState) throw new Error('Native response outcome is unknown; do not resend');
  // Reserve durably before delivery. An uncertain decision cannot be applied twice.
  record.pendingRequests.set(requestId, { ...pending, responseState: 'unknown' });
  persistRecord(state, record);
  state.delivering.set(
    requestId,
    response.answers ? { answers: response.answers } : { decision: response.decision },
  );
  try {
    await record.adapter.respond(pending.nativeId!, response);
  } finally {
    state.delivering.delete(requestId);
  }
}

export async function interruptSession(
  state: ManagerState,
  owner: string,
  id: string,
): Promise<void> {
  const record = ownedRecord(state, owner, id);
  if (!['waiting', 'running'].includes(record.info.state))
    throw new Error('Native session has no running turn');
  await record.adapter!.interrupt();
}
