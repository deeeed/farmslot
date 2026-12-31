import {
  NATIVE_QUEUED_DELIVERY_LABEL,
  nativeDeliveryLabel,
  nativeMessageCancelable,
  nativeMessageShown,
  nativeSteerAvailable,
} from '../client-cache/index.js';
import type { NativeChatAttachmentRef } from '../rpc/native-attachment.js';
import type {
  NativeCommandReceipt,
  NativeSessionEvent,
  NativeSessionInfo,
} from '../rpc/native-session.js';

import { truncateUtf8Text } from './session-origin.js';

/** Maximum UTF-8 byte length for active queued prompt previews on `NativeCommandReceipt`. */
export const NATIVE_QUEUED_TEXT_MAX_BYTES = 4 * 1024;
/** Separator inserted between queued prompt texts when coalesced by `steerAllQueued`. */
export const NATIVE_QUEUED_COALESCE_SEPARATOR = '\n\n---\n\n';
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
  /** What each attachment is; absent when an older host reports only how many there are. */
  attachments?: readonly NativeChatAttachmentRef[];
  /** Whether the host described the attachments, and so can give their bytes back. */
  attachmentsReadable?: boolean;
  deliveryLabel: string;
  cancelable: boolean;
  /** True only when canceling returns the queued message text back to the composer draft. */
  editable: boolean;
  /** True when the host supports editing this queued follow-up's prompt text in place. */
  inlineEditable: boolean;
  /** True when interrupting the active turn will run this queued follow-up now. */
  steerable: boolean;
  isLocal: boolean;
}

/** A message this client sent and still keeps the full text of. */
export interface NativeLocalCommand {
  commandId: string;
  generation: string;
  text: string;
  attachments?: readonly NativeChatAttachmentRef[];
  origin?: 'composer' | 'card';
}

export interface ResolveNativeQueuedFollowUpsInput {
  session?: Pick<NativeSessionInfo, 'state' | 'generation' | 'capabilities' | 'workerManaged'>;
  /** What this client sent: one message, or every one it still tracks. */
  localCommand?: NativeLocalCommand | readonly NativeLocalCommand[];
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

/** Compact queued strip header, e.g. `"Queued (3)"`. */
export function formatNativeQueuedHeader(count: number): string {
  return `Queued (${count})`;
}

/** A queued row's delivery status, or undefined while it simply waits for the next turn. */
export function nativeQueuedRowStatus(
  item: Pick<NativeQueuedFollowUp, 'deliveryLabel'>,
): string | undefined {
  return item.deliveryLabel === NATIVE_QUEUED_DELIVERY_LABEL ? undefined : item.deliveryLabel;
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

/** Coalesce queued prompt texts in FIFO order for `native.session.steerAllQueued`. */
export function coalesceNativeQueuedTexts(texts: readonly string[]): string {
  const nonEmpty = texts.filter((part) => part.trim().length > 0);
  if (nonEmpty.length === 0) return '';
  if (nonEmpty.length === 1) return nonEmpty[0];
  return nonEmpty.join(NATIVE_QUEUED_COALESCE_SEPARATOR);
}

/**
 * Whether `Steer all (N)` can be invoked right now: standalone session with `steerAllQueued`
 * support, at least `minItems` active queued follow-ups (2 where a per-item Steer covers one),
 * none already interrupting, and steer available.
 */
export function canSteerAllQueuedFollowUps(
  session: Pick<NativeSessionInfo, 'state' | 'capabilities' | 'workerManaged'> | undefined,
  items: readonly NativeQueuedFollowUp[],
  pendingRequests: readonly unknown[] = [],
  minItems = 2,
): boolean {
  if (!session || session.workerManaged || !session.capabilities.steerAllQueued) return false;
  if (items.length < minItems) return false;
  if (items.some((item) => item.deliveryLabel === 'Interrupting turn to send next')) return false;
  return nativeSteerAvailable(session, pendingRequests);
}

function resolveQueuedItemText(
  receipt: NativeCommandReceipt,
  local: NativeLocalCommand | undefined,
): Pick<
  NativeQueuedFollowUp,
  'text' | 'textTruncated' | 'attachmentCount' | 'attachments' | 'attachmentsReadable'
> {
  const localText = local?.text;
  // Non-truncated host receipt text is authoritative so cross-client edits appear immediately.
  // For truncated (>4 KiB) receipts, keep the untruncated local text only while it still matches
  // the host prefix so a stale local copy can never overwrite another client's >4 KiB edit.
  let text: string | undefined;
  let textTruncated = false;
  if (receipt.text !== undefined && !receipt.textTruncated) {
    text = receipt.text;
  } else if (
    localText !== undefined &&
    (receipt.text === undefined || localText.startsWith(receipt.text))
  ) {
    text = localText;
  } else {
    text = receipt.text;
    textTruncated = Boolean(receipt.textTruncated);
  }
  const attachments = local ? local.attachments : receipt.attachmentRefs;
  const attachmentCount = local ? (attachments?.length ?? 0) : (receipt.attachmentCount ?? 0);
  return {
    text,
    textTruncated,
    attachmentCount,
    ...(attachments?.length
      ? { attachments, attachmentsReadable: receipt.attachmentRefs !== undefined }
      : {}),
  };
}

function buildNativeQueuedFollowUp(
  session: NonNullable<ResolveNativeQueuedFollowUpsInput['session']>,
  receipt: NativeCommandReceipt,
  local: NativeLocalCommand | undefined,
  hasSteeredQueued: boolean,
  isFirst: boolean,
): NativeQueuedFollowUp {
  const isLocal = local !== undefined;
  const { text, textTruncated, ...files } = resolveQueuedItemText(receipt, local);
  // Worker-managed sessions can contain gateway-issued instructions that reject cancellation,
  // so only expose cancel for non-local queued receipts on standalone sessions.
  const cancelable =
    (isLocal || !session.workerManaged) && nativeMessageCancelable(session, receipt);
  const editable = isLocal && local.origin !== 'card';
  const inlineEditable = Boolean(
    session.capabilities.editQueued &&
    !session.workerManaged &&
    cancelable &&
    !receipt.steered &&
    typeof text === 'string' &&
    text.trim().length > 0 &&
    !textTruncated,
  );
  // Only the first non-steered queued message is guaranteed to drain next on interrupt.
  const steerable =
    session.state === 'running' &&
    Boolean(session.capabilities.interrupt) &&
    !hasSteeredQueued &&
    isFirst;
  return {
    commandId: receipt.commandId,
    ...(text !== undefined ? { text } : {}),
    textTruncated,
    ...files,
    deliveryLabel: nativeDeliveryLabel(receipt),
    cancelable,
    editable,
    inlineEditable,
    steerable,
    isLocal,
  };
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
  const localById = new Map(
    (localCommand ? [localCommand].flat() : [])
      .filter((command) => command.generation === session.generation)
      .map((command) => [command.commandId, command]),
  );

  const queuedReceipts = receipts.filter(
    (receipt) =>
      receipt.generation === session.generation &&
      isNativeReceiptActivelyQueued(receipt) &&
      !nativeMessageShown(events, receipt.commandId),
  );
  const hasSteeredQueued = queuedReceipts.some((receipt) => receipt.steered);

  for (const receipt of queuedReceipts) {
    if (seen.has(receipt.commandId)) continue;
    seen.add(receipt.commandId);
    items.push(
      buildNativeQueuedFollowUp(
        session,
        receipt,
        localById.get(receipt.commandId),
        hasSteeredQueued,
        items.length === 0,
      ),
    );
  }

  return items;
}

/** `waiting`: an earlier message of the session is still unanswered, so this one was not sent. */
export type NativeSendState =
  | { phase: 'waiting' | 'sending' | 'answered' }
  | { phase: 'failed'; error: string };

/**
 * A client's `native.session.send` requests. Each session's go out one at a time, in the order they
 * were queued; a failed one does not hold up the next. Nothing here survives a reload.
 */
export class NativeSendQueue {
  /** Changes with every state, for a view that reads this as an external store. */
  revision = 0;
  private readonly lanes = new Map<string, Promise<unknown>>();
  private readonly sends = new Map<string, NativeSendState>();
  private readonly issued = new Set<string>();
  private readonly listeners = new Set<() => void>();

  state(commandId: string): NativeSendState | undefined {
    return this.sends.get(commandId);
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  /** Settled or dismissed. One still waiting for its turn is then never sent. */
  forget(commandId: string): void {
    this.issued.delete(commandId);
    if (this.sends.delete(commandId)) this.notify();
  }

  /** The host cannot have it: no request for it has gone out since this client queued it. */
  unsent(commandId: string): boolean {
    return this.sends.has(commandId) && !this.issued.has(commandId);
  }

  /**
   * Rejects with the request's error; undefined when the message was forgotten before its request.
   * `ready` runs on the message's turn, just before the request; rejecting there leaves it unsent.
   */
  run<T>(
    session: string,
    commandId: string,
    request: () => Promise<T>,
    ready?: () => Promise<void>,
  ): Promise<T | undefined> {
    this.sends.set(commandId, { phase: 'waiting' });
    this.notify();
    const send = async () => {
      try {
        if (ready && this.sends.has(commandId)) await ready();
        if (!this.sends.has(commandId)) return undefined;
        this.issued.add(commandId);
        this.update(commandId, { phase: 'sending' });
        const result = await request();
        this.update(commandId, { phase: 'answered' });
        return result;
      } catch (error) {
        this.update(commandId, {
          phase: 'failed',
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    };
    const previous = this.lanes.get(session);
    const turn = previous ? previous.then(send, send) : send();
    this.lanes.set(session, turn);
    const done = () => {
      if (this.lanes.get(session) === turn) this.lanes.delete(session);
    };
    void turn.then(done, done);
    return turn;
  }

  private update(commandId: string, state: NativeSendState): void {
    if (!this.sends.has(commandId)) return;
    this.sends.set(commandId, state);
    this.notify();
  }

  private notify(): void {
    this.revision += 1;
    for (const listener of this.listeners) listener();
  }
}

/**
 * Stands in for the receipt of a message the host never took, or whose sender gave up on it, so a
 * card waiting on that reply can be answered again.
 */
export function undeliveredReceipt(
  command: Pick<NativeLocalCommand, 'commandId' | 'generation'>,
): NativeCommandReceipt {
  const { commandId, generation } = command;
  return { commandId, generation, state: 'failed', submitted: false, accepted: false };
}

/** One message still on its way to the host, listed after the host's own queue. */
export interface NativeOutboxItem {
  commandId: string;
  text: string;
  attachmentCount: number;
  /** `unconfirmed`: the host may or may not have it. Sending the same command again is safe. */
  state: 'sending' | 'unconfirmed';
  deliveryLabel: string;
  error?: string;
}

/**
 * The messages this client sent that the host has not reported yet, in send order. A message leaves
 * once a receipt or the conversation shows it. One the queue does not know, as after a reload, got
 * no answer here, so its delivery is unconfirmed.
 */
export function resolveNativeOutbox(input: {
  session?: Pick<NativeSessionInfo, 'generation'>;
  commands: readonly NativeLocalCommand[];
  receipts: readonly NativeCommandReceipt[];
  events: NativeSessionEvent[];
  sends: Pick<NativeSendQueue, 'state'>;
}): NativeOutboxItem[] {
  const { session, commands, receipts, events, sends } = input;
  return commands
    .filter(
      (command) =>
        command.generation === session?.generation &&
        !receipts.some((receipt) => receipt.commandId === command.commandId) &&
        !nativeMessageShown(events, command.commandId),
    )
    .map((command) => {
      const send = sends.state(command.commandId);
      const item = {
        commandId: command.commandId,
        text: command.text,
        attachmentCount: command.attachments?.length ?? 0,
      };
      if (send && send.phase !== 'failed')
        return { ...item, state: 'sending', deliveryLabel: 'Sending…' };
      return {
        ...item,
        state: 'unconfirmed',
        deliveryLabel: 'Delivery unconfirmed',
        ...(send ? { error: send.error } : {}),
      };
    });
}

/**
 * The tool call a steered message waits on. The host records a mid-turn steer as submitted (and
 * writes its `command.submitted`) before the runner takes it; the runner reads it only once the
 * active tool call returns, and confirms with `command.accepted`. So while the turn runs `tool`, a
 * steer this generation the runner has not accepted waits for it. Undefined otherwise.
 */
export function nativeSteerWaitingOnTool(
  session: Pick<NativeSessionInfo, 'state' | 'generation'> | undefined,
  receipts: readonly NativeCommandReceipt[],
  events: NativeSessionEvent[],
  tool: string | undefined,
): string | undefined {
  if (!tool || session?.state !== 'running') return undefined;
  const waiting = receipts.some(
    (receipt) =>
      receipt.steered &&
      !receipt.queued &&
      !receipt.accepted &&
      receipt.state === 'unknown' &&
      receipt.generation === session.generation &&
      !events.some(
        (event) => event.type === 'command.accepted' && event.commandId === receipt.commandId,
      ),
  );
  return waiting ? tool : undefined;
}
