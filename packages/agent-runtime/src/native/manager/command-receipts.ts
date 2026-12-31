import { createHash } from 'node:crypto';

import type { NativeCommandReceipt } from '@farmslot/protocol';
import {
  boundNativeQueuedReceiptText,
  isNativeReceiptActivelyQueued,
} from '@farmslot/protocol/native-session-models/queued-followups';

import type { StoredCommand } from './types.js';

/**
 * Strip journal-only fields (`text`, `attachments`, `leaseId`) and queued preview metadata
 * so passive command observations (`NativeCommandObservation`) and settled receipts stay compact.
 */
export function toPassiveCommandReceipt(command: StoredCommand): NativeCommandReceipt {
  const {
    text: _text,
    textTruncated: _textTruncated,
    attachmentCount: _attachmentCount,
    attachmentRefs: _attachmentRefs,
    leaseId: _leaseId,
    queuedAt: _queuedAt,
    usageLimited: _usageLimited,
    attachments: _attachments,
    inputDigest: _inputDigest,
    ...receipt
  } = command;
  return receipt;
}

/** What a receipt says of its command's files: their count and refs while it waits, then nothing. */
export function queuedAttachmentMetadata(
  command: NativeCommandReceipt & Pick<Partial<StoredCommand>, 'attachments'>,
): Pick<NativeCommandReceipt, 'attachmentCount' | 'attachmentRefs'> {
  const attachmentCount = command.attachments?.length ?? 0;
  if (attachmentCount === 0 || !isNativeReceiptActivelyQueued(command)) return {};
  const { attachmentRefs } = command;
  return { attachmentCount, ...(attachmentRefs ? { attachmentRefs } : {}) };
}

/**
 * Project a stored command into a public `NativeCommandReceipt`.
 * Populates bounded `text` (up to 4 KiB UTF-8), `attachmentCount` and `attachmentRefs` ONLY while
 * the command is actively queued and unsubmitted so completed, failed, or cancelled receipts carry zero bloat.
 */
export function toPublicCommandReceipt(command: StoredCommand): NativeCommandReceipt {
  const base = toPassiveCommandReceipt(command);
  if (!isNativeReceiptActivelyQueued(command)) return base;
  const hasText = typeof command.text === 'string' && command.text.trim().length > 0;
  const bounded = hasText ? boundNativeQueuedReceiptText(command.text) : undefined;
  return {
    ...base,
    ...(bounded ?? {}),
    ...queuedAttachmentMetadata(command),
  };
}

/** Identity of a command's input, kept once its prompt text is released. */
export function commandInputDigest(text: string, attachments: readonly unknown[] = []): string {
  return createHash('sha256')
    .update(JSON.stringify([text, attachments]))
    .digest('base64url');
}

/** Whether a retry of `commandId` carries the same input as the stored command. */
export function sameCommandInput(
  command: StoredCommand,
  text: string,
  attachments: readonly unknown[] | undefined,
): boolean {
  if (command.inputDigest !== undefined)
    return command.inputDigest === commandInputDigest(text, attachments);
  return (
    command.text === text &&
    JSON.stringify(command.attachments ?? []) === JSON.stringify(attachments ?? [])
  );
}

/**
 * Input that can never be sent again: submitted and finished, or cancelled with no way back to
 * the queue. A message merged into a steer returns to the queue if that steer is refused, so it
 * stays whole until the steer completes.
 */
function isSpentInput(
  command: StoredCommand,
  lookup: (commandId: string) => StoredCommand | undefined,
): boolean {
  if (command.submitted) return command.state === 'completed' || command.state === 'failed';
  if (command.outcome !== 'cancelled') return false;
  if (!command.mergedIntoCommandId) return true;
  return lookup(command.mergedIntoCommandId)?.state === 'completed';
}

/**
 * Release a spent command's prompt text and attachments, keeping their digest so a retry with the
 * same command ID stays idempotent. A long-lived session otherwise holds every prompt it was ever
 * sent, twice (receipt and persisted encoding), for its whole lifetime.
 */
export function releaseSpentInput(
  command: StoredCommand,
  lookup: (commandId: string) => StoredCommand | undefined,
): void {
  if (command.inputDigest !== undefined || !isSpentInput(command, lookup)) return;
  command.inputDigest = commandInputDigest(command.text, command.attachments);
  command.text = '';
  delete command.attachments;
  delete command.attachmentRefs;
}
