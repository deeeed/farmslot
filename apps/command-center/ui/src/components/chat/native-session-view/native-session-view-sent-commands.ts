import type { NativeCommandReceipt, NativeSessionEvent } from '@farmslot/protocol';
import { nativeCommandLockSettled, nativeMessageDropped } from '@farmslot/protocol/client-cache';
import {
  formatNativeQueuedTruncatedNotice,
  isNativeReceiptActivelyQueued,
  NativeSendQueue,
} from '@farmslot/protocol/native-session-models/queued-followups';

import { safeLsGet, safeLsRemove, safeLsSet } from '../../../utils/storage.js';

import type { NativeSessionViewState } from './native-session-view-state.js';
import type { LocalCommand } from './native-session-view-types.js';

/** Every session's sends from this page, whichever view queued them. */
export const nativeSends = new NativeSendQueue();

type QueuedCommandsHost = Pick<NativeSessionViewState, 'queuedCommands' | 'sessionKey'>;

/** `outbox`: sent by this browser, not yet in the host's queue or conversation. */
type StoredCommandList = 'queued' | 'outbox';

const storedCommandId = (item: unknown) =>
  item && typeof item === 'object' && 'commandId' in item
    ? Reflect.get(item, 'commandId')
    : undefined;

/**
 * One of the session's saved command lists, shared by every tab on this browser profile.
 * Unvalidated: the reader checks each record against the session it opens.
 */
export function readStoredCommands(
  host: Pick<NativeSessionViewState, 'sessionKey'>,
  list: StoredCommandList,
  sessionId: string,
): unknown[] {
  const raw = safeLsGet(host.sessionKey(`${list}:${sessionId}`));
  try {
    const stored: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(stored) ? stored : [];
  } catch {
    // A corrupt entry only loses local text: the host receipts still list every message it has.
    return [];
  }
}

/**
 * Writes this tab's changes into a saved list by command id, keeping records another tab of the
 * same session saved meanwhile. False when the browser refused the write.
 */
export function storeCommands(
  host: Pick<NativeSessionViewState, 'sessionKey'>,
  list: StoredCommandList,
  sessionId: string,
  changed: readonly LocalCommand[],
  removed: ReadonlySet<string> = new Set(),
  first = false,
): boolean {
  const byId = new Map(changed.map((command) => [command.commandId, command]));
  const stored = readStoredCommands(host, list, sessionId).flatMap((item) => {
    const id = storedCommandId(item);
    if (typeof id !== 'string') return [item];
    if (removed.has(id)) return [];
    const replacement = byId.get(id);
    byId.delete(id);
    return [replacement ?? item];
  });
  const next = first ? [...byId.values(), ...stored] : [...stored, ...byId.values()];
  const key = host.sessionKey(`${list}:${sessionId}`);
  if (next.length) return safeLsSet(key, JSON.stringify(next));
  safeLsRemove(key);
  return true;
}

/**
 * The queued copy carrying another client's latest edit, while the host still holds it, or the same
 * object when nothing changed. `text` stays this client's own message, so the queued strip keeps the
 * host's bounded preview non-editable; `editedText` is only what a cancel or drop gives back. A long
 * edit arrives as the host's 4 KiB preview, all any client can recover, marked as cut short.
 */
function withReceiptText(command: LocalCommand, receipt: NativeCommandReceipt): LocalCommand {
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
 * Moves each pending message into the queue once the host holds it there, so the queued strip is
 * its only bubble. A queued message keeps the host's latest
 * text and leaves when it settles; one the host dropped unsent returns that text to the composer
 * (a card's reply does not).
 */
export function reconcileQueuedCommands(
  host: NativeSessionViewState,
  receipts: readonly NativeCommandReceipt[],
  events: NativeSessionEvent[],
): void {
  const generation = host.session?.generation;
  if (!generation) return;
  const receiptOf = (command: LocalCommand) =>
    receipts.find(
      (item) => item.commandId === command.commandId && item.generation === command.generation,
    );
  const moved = host.pendingCommands.filter(
    (command) =>
      command.generation === generation && isNativeReceiptActivelyQueued(receiptOf(command)),
  );
  const settled: NativeCommandReceipt[] = [];
  const removed = new Set<string>();
  const changed: LocalCommand[] = [...moved];
  const returned: string[] = [];
  const kept = host.queuedCommands.flatMap((command) => {
    const receipt = receiptOf(command);
    if (receipt && isNativeReceiptActivelyQueued(receipt)) {
      const current = withReceiptText(command, receipt);
      if (current !== command) changed.push(current);
      return [current];
    }
    if (!nativeCommandLockSettled(command, generation, receipt, events)) return [command];
    if (receipt) settled.push(receipt);
    removed.add(command.commandId);
    if (nativeMessageDropped(receipt) && command.origin !== 'card')
      returned.push(command.editedText ?? command.text);
    return [];
  });
  if (!changed.length && !removed.size) return;
  host.queuedCommands = [...kept, ...moved];
  // A refused write keeps the outbox copy: a reload reads the message from there and moves it again.
  const saved = storeCommands(host, 'queued', host.selectedId, changed, removed);
  const retired = new Set(removed);
  if (moved.length) {
    host.pendingCommands = host.pendingCommands.filter((command) => !moved.includes(command));
    for (const { commandId } of moved) {
      nativeSends.forget(commandId);
      if (saved) retired.add(commandId);
    }
  }
  if (retired.size) storeCommands(host, 'outbox', host.selectedId, [], retired);
  if (settled.length) host.reconcileQueuedCardReceipts(settled);
  if (!returned.length) return;
  host.draft = [...returned, host.draft.trim()].filter(Boolean).join('\n\n');
  safeLsSet(host.sessionKey(`draft:${host.selectedId}`), host.draft);
}

/** Keeps this client's copy of a queued message in step with an in-place edit. */
export function updateQueuedCommandText(
  host: QueuedCommandsHost,
  commandId: string,
  text: string,
): void {
  const edited = host.queuedCommands.find((command) => command.commandId === commandId);
  if (!edited) return;
  const { editedText: _previous, ...original } = edited;
  const current = { ...original, text };
  host.queuedCommands = host.queuedCommands.map((command) =>
    command === edited ? current : command,
  );
  storeCommands(host, 'queued', edited.sessionId, [current]);
}
