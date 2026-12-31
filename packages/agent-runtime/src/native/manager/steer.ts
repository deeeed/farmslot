import type {
  NativeChatAttachmentInput,
  NativeSessionSendResult,
  NativeSessionSteerAllQueuedResult,
} from '@farmslot/protocol';

import { toPublicAttachmentRefs } from '../attachments.js';
import { isInteractiveCompactCommand, resolveBundledSkill } from '../commands.js';
import { NativeRequestRefused } from '../process.js';
import type { NativeAdapterAttachment } from '../types.js';

import { assertAccountCurrent, assertAdmissionOpen } from './admission.js';
import { appendSessionEvent } from './events.js';
import {
  assertCompactionReady,
  queuedAttachments,
  resolveTurnAttachments,
  scheduleQueuedInput,
  sendSessionInput,
} from './input-queue.js';
import { persistRecord } from './journal.js';
import { ownedRecord } from './process-liveness.js';
import { isActivelyQueuedForGeneration, QueueDrainRefused } from './queued-controls.js';
import type { ManagerState, SessionRecord, StoredCommand } from './types.js';

async function steerViaInterrupt(
  state: ManagerState,
  record: SessionRecord,
  commandId: string,
  text: string,
  normalizedAttachments?: NativeChatAttachmentInput[],
  resolvedAttachments?: NativeAdapterAttachment[],
): Promise<NativeSessionSendResult> {
  const queued: StoredCommand = {
    text,
    ...queuedAttachments(normalizedAttachments, resolvedAttachments),
    commandId,
    generation: record.info.generation,
    state: 'pending',
    queued: true,
    submitted: false,
    accepted: false,
    steered: true,
    leaseId: record.info.workerLeaseId,
    queuedAt: new Date().toISOString(),
  };
  // Durable before interrupting so a crash or disconnect never loses the steered message.
  record.commands.set(commandId, queued);
  persistRecord(state, record);
  try {
    await record.adapter!.interrupt();
  } catch (error) {
    // If the active turn ended cleanly in the race window, drain the queued steered input now.
    if (state.sessions.get(record.info.id)?.info.state === 'idle') {
      scheduleQueuedInput(state, record);
    } else {
      // Mark an unsubmitted queued command failed in the append-only journal so
      // scheduleQueuedInput never drains it and a client retry never creates duplicates.
      if (queued.queued && !queued.submitted && record.commands.get(commandId) === queued) {
        queued.queued = false;
        queued.state = 'failed';
        queued.outcome = 'failed';
        persistRecord(state, record);
      }
      throw error;
    }
  }
  return {
    commandId,
    queued: true,
    state: queued.state,
    submitted: queued.submitted,
    accepted: queued.accepted,
    steered: true,
  };
}

async function steerDirectly(
  state: ManagerState,
  record: SessionRecord,
  commandId: string,
  text: string,
  normalizedAttachments?: NativeChatAttachmentInput[],
  resolvedAttachments?: NativeAdapterAttachment[],
): Promise<NativeSessionSendResult> {
  const command: StoredCommand = {
    text,
    ...(normalizedAttachments ? { attachments: normalizedAttachments } : {}),
    commandId,
    generation: record.info.generation,
    state: 'unknown',
    submitted: true,
    accepted: false,
    steered: true,
    leaseId: record.info.workerLeaseId,
  };
  record.commands.set(commandId, command);
  (record.steering ??= new Set()).add(commandId);
  const publicAttachments = toPublicAttachmentRefs(resolvedAttachments);
  // A crash after this durable reservation must never trigger a resend.
  appendSessionEvent(state, record, {
    type: 'command.submitted',
    commandId,
    text,
    data: { directSteer: true },
    ...(publicAttachments ? { attachments: publicAttachments } : {}),
  });
  try {
    await record.adapter!.steer!(
      resolveBundledSkill(text, record.discoveredSkills),
      commandId,
      resolvedAttachments,
    );
  } catch (error) {
    // Only a refusal proves the runner did not take it; a lost reply (exit, timeout) may have.
    const refused = error instanceof NativeRequestRefused;
    if (refused) {
      command.state = 'failed';
      command.outcome = 'failed';
    }
    appendSessionEvent(state, record, {
      type: 'error',
      commandId,
      text: refused
        ? `The runner did not add the message to its turn: ${error.message}`
        : `No reply from the runner; whether it added the message is unknown: ${(error as Error).message}`,
    });
  }
  return {
    commandId,
    submitted: command.submitted,
    accepted: command.accepted,
    state: command.state,
    steered: true,
  };
}

/**
 * Steers a running turn. Runners with native mid-turn steer (`capabilities.steer`) receive the
 * message directly into the running turn; runners that support interruption only
 * (`capabilities.interrupt`) durably queue the message with `steered: true` (drained ahead of
 * ordinary queued input) and interrupt the active turn so it runs next, unless async subagents
 * are running. Otherwise it is an ordinary send. The intent is journaled before the runner write,
 * like any submission; a refusal fails the command and nothing is resent.
 */
export async function steerSessionInput(
  state: ManagerState,
  owner: string,
  id: string,
  commandId: string,
  text: string,
  attachments?: NativeChatAttachmentInput[],
  drainQueued?: () => Promise<NativeSessionSteerAllQueuedResult>,
): Promise<NativeSessionSendResult> {
  const record = ownedRecord(state, owner, id);
  const adapter = record.adapter;
  const normalizedAttachments = attachments?.length ? attachments : undefined;
  const steerCapable = Boolean(adapter?.steer && record.info.capabilities.steer);
  // A turn the runner started itself may have nothing to steer into: the message waits in the queue.
  const nativeSteer = steerCapable && adapter?.canSteer?.() !== false;
  // Interrupting cancels the runner's async subagents with the turn. While they run, the message
  // waits in the queue instead (the receipt says queued, not steered).
  const interruptSteer =
    !steerCapable &&
    Boolean(adapter?.interrupt && record.info.capabilities.interrupt) &&
    !adapter?.hasRunningSubagents?.();
  if (
    record.commands.has(commandId) ||
    (record.info.runner === 'claude' && isInteractiveCompactCommand(text)) ||
    (!nativeSteer && !interruptSteer) ||
    record.info.state !== 'running' ||
    record.pendingRequests.size ||
    record.sending
  )
    return sendSessionInput(state, owner, id, commandId, text, normalizedAttachments);
  // A replay goes through send above, which answers it. Defensive: a fence is only taken with
  // no session running, and steering needs a running one.
  assertAdmissionOpen(state);
  assertAccountCurrent(record);
  assertCompactionReady(record);
  const resolvedAttachments = resolveTurnAttachments(state, record, normalizedAttachments);
  if (interruptSteer)
    return steerViaInterrupt(
      state,
      record,
      commandId,
      text,
      normalizedAttachments,
      resolvedAttachments,
    );
  // Only an incoming direct steer can keep a turn open indefinitely. Explicit queue
  // drains call this without a callback so their command-ID snapshot stays authoritative.
  if (drainQueued) {
    const queued = queuedInputKind(record);
    if (queued === 'compaction')
      return sendSessionInput(state, owner, id, commandId, text, normalizedAttachments);
    if (queued) {
      const { generation, workerLeaseId } = record.info;
      let deliver = steerSessionInput;
      try {
        await drainQueued();
      } catch (error) {
        // Only a clean refusal leaves the original queue intact for an ordinary send.
        if (!(error instanceof QueueDrainRefused)) throw error;
        deliver = sendSessionInput;
      }
      if (
        state.sessions.get(id) !== record ||
        generation !== record.info.generation ||
        workerLeaseId !== record.info.workerLeaseId
      )
        throw new Error('Native session changed while draining queued messages');
      return deliver(state, owner, id, commandId, text, normalizedAttachments);
    }
  }
  return steerDirectly(state, record, commandId, text, normalizedAttachments, resolvedAttachments);
}

function queuedInputKind(record: SessionRecord): 'compaction' | 'messages' | undefined {
  let queued: 'messages' | undefined;
  for (const pending of record.commands.queuedValues()) {
    if (!isActivelyQueuedForGeneration(record, pending)) continue;
    if (isInteractiveCompactCommand(pending.text)) return 'compaction';
    queued = 'messages';
  }
  return queued;
}
