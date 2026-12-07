import {
  nativeDeliveryLabel,
  nativeMessageCancelable,
  nativeMessageShown,
} from '../client-cache/index.js';
import type {
  NativeCommandReceipt,
  NativeSessionEvent,
  NativeSessionInfo,
} from '../rpc/native-session.js';

import { truncateUtf8Text } from './session-origin.js';

/** Maximum UTF-8 byte length for active queued prompt previews on `NativeCommandReceipt`. */
export const NATIVE_QUEUED_TEXT_MAX_BYTES = 4 * 1024;
/** Maximum characters shown on a single-line collapsed queued follow-up preview. */
export const NATIVE_QUEUED_PREVIEW_MAX_CHARS = 110;
/** Legacy fallback label when a remote host predates queued receipt text previews. */
export const NATIVE_QUEUED_FALLBACK_LABEL = 'Queued follow-up from another client';
/** Tooltip / disclosure hint explaining why full text is unavailable on older hosts. */
export const NATIVE_QUEUED_LEGACY_HINT =
  'Queued from another client; prompt preview requires an updated host.';

export interface NativeQueuedFollowUp {
  commandId: string;
  text?: string;
  textTruncated: boolean;
  attachmentCount: number;
  deliveryLabel: string;
  cancelable: boolean;
  /** True only when canceling returns the queued message text back to the composer draft. */
  editable: boolean;
  /** True when interrupting the active turn will run this queued follow-up now. */
  steerable: boolean;
  isLocal: boolean;
}

export interface ResolveNativeQueuedFollowUpsInput {
  session?: Pick<NativeSessionInfo, 'state' | 'generation' | 'capabilities' | 'workerManaged'>;
  localCommand?: {
    commandId: string;
    generation: string;
    text: string;
    attachments?: readonly unknown[];
    origin?: 'composer' | 'card';
  };
  receipts: readonly NativeCommandReceipt[];
  events: NativeSessionEvent[];
}

/** True only while a command is actively waiting in the host queue and has not been submitted. */
export function isNativeReceiptActivelyQueued(
  receipt: Pick<NativeCommandReceipt, 'queued' | 'submitted' | 'state'> | undefined,
): boolean {
  return Boolean(
    receipt?.queued &&
    !receipt.submitted &&
    receipt.state !== 'failed' &&
    receipt.state !== 'completed',
  );
}

/** Bound queued prompt text to `NATIVE_QUEUED_TEXT_MAX_BYTES` without splitting UTF-8 code points. */
export function boundNativeQueuedReceiptText(text: string): {
  text: string;
  textTruncated?: true;
} {
  const bounded = truncateUtf8Text(text, NATIVE_QUEUED_TEXT_MAX_BYTES);
  return {
    text: bounded.text,
    ...(bounded.truncated ? { textTruncated: true as const } : {}),
  };
}

/** Short attachment count pill text (e.g. `"1 attachment"` / `"3 attachments"`), or undefined if 0. */
export function formatNativeQueuedAttachmentCount(count: number): string | undefined {
  if (count <= 0) return undefined;
  return count === 1 ? '1 attachment' : `${count} attachments`;
}

/** Shared truncation caption derived from `NATIVE_QUEUED_TEXT_MAX_BYTES`. */
export function formatNativeQueuedTruncatedNotice(): string {
  return `Queued prompt preview truncated at ${Math.round(NATIVE_QUEUED_TEXT_MAX_BYTES / 1024)} KiB.`;
}

/** Collapse a queued follow-up into a crisp single-line summary for collapsed rows. */
export function summarizeNativeQueuedFollowUp(
  item: { text?: string; attachmentCount?: number },
  maxChars = NATIVE_QUEUED_PREVIEW_MAX_CHARS,
): string {
  const firstLine = item.text
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (firstLine) {
    const limit = Math.max(2, Math.floor(maxChars));
    if (firstLine.length <= limit) return firstLine;
    let preview = '';
    let count = 0;
    for (const point of firstLine) {
      if (count + 1 >= limit) return `${preview}…`;
      preview += point;
      count += 1;
    }
    return preview;
  }
  const attachments = item.attachmentCount ?? 0;
  if (attachments > 0) {
    return attachments === 1 ? '1 attachment queued' : `${attachments} attachments queued`;
  }
  return NATIVE_QUEUED_FALLBACK_LABEL;
}

/**
 * Derive host-confirmed queued follow-up messages in host insertion order so Command Center and
 * Companion both display real queued prompt previews without mislabeling unconfirmed/steered sends
 * or reordering messages queued by other clients.
 */
export function resolveNativeQueuedFollowUps(
  input: ResolveNativeQueuedFollowUpsInput,
): NativeQueuedFollowUp[] {
  const { session, localCommand, receipts, events } = input;
  if (!session) return [];
  const items: NativeQueuedFollowUp[] = [];
  const seen = new Set<string>();
  const matchingLocal =
    localCommand && localCommand.generation === session.generation ? localCommand : undefined;

  const queuedReceipts = receipts.filter(
    (receipt) =>
      receipt.generation === session.generation &&
      isNativeReceiptActivelyQueued(receipt) &&
      !nativeMessageShown(events, receipt.commandId),
  );
  const hasSteeredQueued = queuedReceipts.some((receipt) => receipt.steered);

  for (const receipt of queuedReceipts) {
    if (seen.has(receipt.commandId)) {
      continue;
    }
    seen.add(receipt.commandId);
    const isLocal = matchingLocal?.commandId === receipt.commandId;
    const text = (isLocal && matchingLocal ? matchingLocal.text : undefined) ?? receipt.text;
    const textTruncated = Boolean(!isLocal && receipt.textTruncated);
    const attachmentCount =
      (isLocal && matchingLocal ? (matchingLocal.attachments?.length ?? 0) : undefined) ??
      receipt.attachmentCount ??
      0;
    // Worker-managed sessions can contain gateway-issued instructions that reject cancellation,
    // so only expose cancel for non-local queued receipts on standalone sessions.
    const cancelable =
      (isLocal || !session.workerManaged) && nativeMessageCancelable(session, receipt);
    const editable = isLocal && matchingLocal?.origin !== 'card';
    // Only the first non-steered queued message is guaranteed to drain next on interrupt.
    const steerable =
      session.state === 'running' &&
      Boolean(session.capabilities.interrupt) &&
      !hasSteeredQueued &&
      items.length === 0;
    items.push({
      commandId: receipt.commandId,
      ...(text !== undefined ? { text } : {}),
      textTruncated,
      attachmentCount,
      deliveryLabel: nativeDeliveryLabel(receipt),
      cancelable,
      editable,
      steerable,
      isLocal,
    });
  }

  return items;
}
