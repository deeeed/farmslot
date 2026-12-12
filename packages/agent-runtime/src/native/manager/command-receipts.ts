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
    leaseId: _leaseId,
    queuedAt: _queuedAt,
    attachments: _attachments,
    ...receipt
  } = command;
  return receipt;
}

/**
 * Project a stored command into a public `NativeCommandReceipt`.
 * Populates bounded `text` (up to 4 KiB UTF-8) and `attachmentCount` ONLY while the command
 * is actively queued and unsubmitted so completed, failed, or cancelled receipts carry zero bloat.
 */
export function toPublicCommandReceipt(command: StoredCommand): NativeCommandReceipt {
  const base = toPassiveCommandReceipt(command);
  if (!isNativeReceiptActivelyQueued(command)) return base;
  const attachmentCount = command.attachments?.length ?? 0;
  const hasText = typeof command.text === 'string' && command.text.trim().length > 0;
  const bounded = hasText ? boundNativeQueuedReceiptText(command.text) : undefined;
  return {
    ...base,
    ...(bounded ?? {}),
    ...(attachmentCount > 0 ? { attachmentCount } : {}),
  };
}
