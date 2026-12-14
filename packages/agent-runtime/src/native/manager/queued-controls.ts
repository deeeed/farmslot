import { randomUUID } from 'node:crypto';

import {
  NATIVE_ATTACHMENT_MAX_COUNT,
  NATIVE_QUEUED_EDIT_MAX_BYTES,
  type NativeChatAttachmentInput,
  type NativeCommandReceipt,
  type NativeSessionSteerAllQueuedResult,
} from '@farmslot/protocol';
import {
  coalesceNativeQueuedTexts,
  isNativeReceiptActivelyQueued,
} from '@farmslot/protocol/native-session-models/queued-followups';

import { assertAccountCurrent, assertAdmissionOpen } from './admission.js';
import { toPublicCommandReceipt } from './command-receipts.js';
import {
  assertCompactionReady,
  resolveTurnAttachments,
  scheduleQueuedInput,
} from './input-queue.js';
import { persistRecord } from './journal.js';
import { ownedRecord } from './process-liveness.js';
import { steerSessionInput } from './steer.js';
import type { ManagerState, SessionRecord, StoredCommand } from './types.js';

const QUEUED_CONSUMED_MESSAGE = 'Queued message already started or was removed';

interface QueuedCommandSnapshot {
  command: StoredCommand;
  previousState: StoredCommand['state'];
  previousOutcome: StoredCommand['outcome'];
  previousMergedInto: StoredCommand['mergedIntoCommandId'];
}

// Only a preflight rejection or a durably restored refusal permits an ordinary send.
export class QueueDrainRefused extends Error {}

export function isActivelyQueuedForGeneration(
  record: Pick<SessionRecord, 'info'>,
  command: StoredCommand,
): boolean {
  return Boolean(
    isNativeReceiptActivelyQueued(command) &&
    command.outcome === undefined &&
    command.generation === record.info.generation &&
    command.leaseId === record.info.workerLeaseId,
  );
}

/**
 * Updates an actively queued follow-up's prompt text in place, preserving its FIFO position,
 * command ID, and staged attachments. Synchronous on the event loop so it cannot race with
 * `scheduleQueuedInput` or `submitCommand`.
 */
export function editQueuedCommand(
  state: ManagerState,
  owner: string,
  id: string,
  commandId: string,
  text: string,
): NativeCommandReceipt {
  if (typeof text !== 'string' || !text.trim()) {
    throw Object.assign(new Error('Queued message text must be a nonempty string'), {
      code: 'INVALID_PARAMS',
    });
  }
  if (Buffer.byteLength(text, 'utf8') > NATIVE_QUEUED_EDIT_MAX_BYTES) {
    throw Object.assign(
      new Error(`Queued message text exceeds ${NATIVE_QUEUED_EDIT_MAX_BYTES} bytes`),
      { code: 'INVALID_PARAMS' },
    );
  }
  const record = ownedRecord(state, owner, id);
  const command = record.commands.get(commandId);
  if (!command) {
    throw Object.assign(new Error(QUEUED_CONSUMED_MESSAGE), { code: 'NOT_FOUND' });
  }
  if (!isActivelyQueuedForGeneration(record, command) || command.steered) {
    throw Object.assign(new Error(QUEUED_CONSUMED_MESSAGE), { code: 'ALREADY_CONSUMED' });
  }
  const previousText = command.text;
  if (previousText !== text) {
    command.text = text;
    try {
      // Durable before replying: persistRecord also broadcasts updated public receipts to subscribers.
      persistRecord(state, record);
    } catch (error) {
      command.text = previousText;
      throw error;
    }
  }
  return toPublicCommandReceipt(command);
}

function collectCoalescedAttachments(
  targets: readonly StoredCommand[],
): NativeChatAttachmentInput[] | undefined {
  const combined: NativeChatAttachmentInput[] = [];
  const seen = new Set<string>();
  for (const command of targets) {
    for (const attachment of command.attachments ?? []) {
      if (seen.has(attachment.attachmentId)) continue;
      seen.add(attachment.attachmentId);
      combined.push(attachment);
    }
  }
  if (combined.length > NATIVE_ATTACHMENT_MAX_COUNT) {
    throw Object.assign(
      new QueueDrainRefused(
        `Cannot coalesce queued messages: combined attachments (${combined.length}) exceed the limit of ${NATIVE_ATTACHMENT_MAX_COUNT}`,
      ),
      { code: 'INVALID_PARAMS' },
    );
  }
  return combined.length > 0 ? combined : undefined;
}

function assertSteerAllPreconditions(record: SessionRecord): void {
  if (!record.adapter || ['starting', 'closing', 'closed', 'failed'].includes(record.info.state)) {
    throw new Error('Native session cannot accept input in its current state');
  }
  if (record.pendingRequests.size > 0) {
    throw Object.assign(
      new Error('Answer pending runner requests before steering queued messages'),
      { code: 'NATIVE_SESSION_BUSY' },
    );
  }
  if (record.sending || record.info.state === 'waiting') {
    throw Object.assign(
      new Error('Wait for the active turn submission before steering queued messages'),
      {
        code: 'NATIVE_SESSION_BUSY',
      },
    );
  }
  if (record.info.state === 'running') {
    const canSteer =
      Boolean(record.adapter.steer && record.info.capabilities.steer) ||
      Boolean(record.info.capabilities.interrupt);
    if (!canSteer) {
      throw Object.assign(
        new Error('Runner does not support steering or interrupting the active turn'),
        { code: 'INVALID_PARAMS' },
      );
    }
  }
}

function restoreQueuedSnapshots(
  state: ManagerState,
  record: SessionRecord,
  snapshots: readonly QueuedCommandSnapshot[],
  primaryError: unknown,
): never {
  for (const snap of snapshots) {
    snap.command.queued = true;
    snap.command.state = snap.previousState;
    if (snap.previousOutcome !== undefined) snap.command.outcome = snap.previousOutcome;
    else delete snap.command.outcome;
    if (snap.previousMergedInto !== undefined) {
      snap.command.mergedIntoCommandId = snap.previousMergedInto;
    } else {
      delete snap.command.mergedIntoCommandId;
    }
  }
  try {
    persistRecord(state, record);
  } catch (restoreError) {
    const primaryMessage =
      primaryError instanceof Error ? primaryError.message : String(primaryError);
    throw new AggregateError(
      [primaryError, restoreError],
      `Steer failed and restoring queued messages could not be persisted: ${primaryMessage}`,
    );
  }
  // If the active turn ended while steering (the typical refusal race), drain the restored
  // queue immediately rather than stranding restored messages in an idle session.
  scheduleQueuedInput(state, record);
  throw primaryError;
}

/**
 * Atomically drains active queued follow-ups in FIFO order, coalesces their prompt text and staged
 * attachments, cancels the individual queued receipts, and delivers one combined steer turn.
 */
export async function steerAllQueuedCommands(
  state: ManagerState,
  owner: string,
  id: string,
  commandIds?: readonly string[],
): Promise<NativeSessionSteerAllQueuedResult> {
  const record = ownedRecord(state, owner, id);
  assertAccountCurrent(record);
  assertAdmissionOpen(state);
  assertCompactionReady(record);

  const activeQueued = [...record.commands.values()].filter((command) =>
    isActivelyQueuedForGeneration(record, command),
  );
  if (activeQueued.some((command) => command.steered)) {
    throw Object.assign(new Error('A steered message is already interrupting the current turn'), {
      code: 'NATIVE_SESSION_BUSY',
    });
  }
  const allowedIds = commandIds ? new Set(commandIds) : undefined;
  const targets = activeQueued.filter(
    (command) => !allowedIds || allowedIds.has(command.commandId),
  );
  if (targets.length === 0) {
    return { steered: false, count: 0, mergedCommandIds: [] };
  }

  assertSteerAllPreconditions(record);

  const combinedText = coalesceNativeQueuedTexts(targets.map((command) => command.text));
  const combinedAttachments = collectCoalescedAttachments(targets);
  if (!combinedText.trim() && !combinedAttachments?.length) {
    throw Object.assign(new Error('Queued messages contain no text or attachments to steer'), {
      code: 'INVALID_PARAMS',
    });
  }
  // Pre-validate all staged attachments before mutating any queued receipts.
  resolveTurnAttachments(state, record, combinedAttachments);

  const combinedCommandId = randomUUID();
  const snapshots: QueuedCommandSnapshot[] = targets.map((command) => ({
    command,
    previousState: command.state,
    previousOutcome: command.outcome,
    previousMergedInto: command.mergedIntoCommandId,
  }));

  for (const command of targets) {
    command.queued = false;
    command.state = 'failed';
    command.outcome = 'cancelled';
    command.mergedIntoCommandId = combinedCommandId;
  }

  let result;
  try {
    // steerSessionInput writes both the cancelled queued entries and the new combined steer
    // command in the same durable journal commit before touching the runner adapter.
    result = await steerSessionInput(
      state,
      owner,
      id,
      combinedCommandId,
      combinedText,
      combinedAttachments,
    );
  } catch (error) {
    // If the combined command was never submitted (e.g. interrupt refused or disk write failed),
    // restore the original queued messages durably so none of the operator's prompts are lost.
    const combined = record.commands.get(combinedCommandId);
    if (!combined?.submitted) {
      restoreQueuedSnapshots(state, record, snapshots, error);
    }
    throw error;
  }

  // Native mid-turn steer (`steerDirectly`) catches `NativeRequestRefused` and returns
  // `state: 'failed'` rather than throwing. Because refusal proves the runner did not take the
  // combined message, restore the original queued messages durably and surface the refusal.
  if (result.state === 'failed') {
    restoreQueuedSnapshots(
      state,
      record,
      snapshots,
      new QueueDrainRefused('Runner refused the steered message; queued messages were preserved'),
    );
  }

  return {
    steered: true,
    count: targets.length,
    mergedCommandIds: targets.map((command) => command.commandId),
    commandId: result.commandId,
    ...(result.queued ? { queued: true } : {}),
    submitted: result.submitted,
    state: result.state,
    accepted: result.accepted,
  };
}
