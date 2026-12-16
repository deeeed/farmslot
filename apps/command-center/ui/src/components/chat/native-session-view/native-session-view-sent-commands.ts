import type { NativeCommandReceipt, NativeSessionEvent } from '@farmslot/protocol';
import { nativeCommandLockSettled, nativeMessageDropped } from '@farmslot/protocol/client-cache';
import {
  formatNativeQueuedTruncatedNotice,
  isNativeReceiptActivelyQueued,
} from '@farmslot/protocol/native-session-models/queued-followups';

import { safeLsGet, safeLsRemove, safeLsSet } from '../../../utils/storage.js';

import type { NativeSessionViewState } from './native-session-view-state.js';
import type { LocalCommand } from './native-session-view-types.js';

type QueuedCommandsHost = Pick<NativeSessionViewState, 'queuedCommands' | 'sessionKey'>;

const storedCommandId = (item: unknown) =>
  item && typeof item === 'object' && 'commandId' in item
    ? Reflect.get(item, 'commandId')
    : undefined;

/**
 * The session's saved queue records, shared by every tab on this browser profile. Unvalidated:
 * the reader checks each record against the session it opens.
 */
export function readStoredQueuedCommands(
  host: Pick<NativeSessionViewState, 'sessionKey'>,
  sessionId: string,
): unknown[] {
  const raw = safeLsGet(host.sessionKey(`queued:${sessionId}`));
  try {
    const stored: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(stored) ? stored : [];
  } catch {
    // A corrupt entry only loses local text: the host receipts still list every queued message.
    return [];
  }
}

/**
 * Writes this tab's changes into the saved queue by command id, keeping records another tab of
 * the same session saved meanwhile.
 */
function storeQueuedCommands(
  host: QueuedCommandsHost,
  sessionId: string,
  changed: readonly LocalCommand[],
  removed: ReadonlySet<string> = new Set(),
): void {
  const byId = new Map(changed.map((command) => [command.commandId, command]));
  const stored = readStoredQueuedCommands(host, sessionId).flatMap((item) => {
    const id = storedCommandId(item);
    if (typeof id !== 'string') return [item];
    if (removed.has(id)) return [];
    const replacement = byId.get(id);
    byId.delete(id);
    return [replacement ?? item];
  });
  const next = [...stored, ...byId.values()];
  const key = host.sessionKey(`queued:${sessionId}`);
  if (next.length) safeLsSet(key, JSON.stringify(next));
  else safeLsRemove(key);
}

/**
 * The queued copy carrying another client's in-place edit, while the host still holds it. A long
 * edit arrives as the host's bounded preview: that is all any client can recover, so it is kept
 * with a note that the text is incomplete rather than the stale pre-edit text.
 */
function withReceiptText(command: LocalCommand, receipt: NativeCommandReceipt): LocalCommand {
  if (receipt.text === undefined) return command;
  if (!receipt.textTruncated)
    return receipt.text === command.text ? command : { ...command, text: receipt.text };
  if (command.text.startsWith(receipt.text)) return command;
  return { ...command, text: `${receipt.text}\n\n[${formatNativeQueuedTruncatedNotice()}]` };
}

/**
 * Moves the pending message into the queue once the host holds it there, so the composer can queue
 * the next one and the queued strip is its only bubble. A queued message keeps the host's latest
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
  const local = host.localCommand;
  const moved =
    local && local.generation === generation && isNativeReceiptActivelyQueued(receiptOf(local));
  const settled: NativeCommandReceipt[] = [];
  const removed = new Set<string>();
  const changed: LocalCommand[] = moved ? [local] : [];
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
    if (nativeMessageDropped(receipt) && command.origin !== 'card') returned.push(command.text);
    return [];
  });
  if (!changed.length && !removed.size) return;
  host.queuedCommands = moved ? [...kept, local] : kept;
  storeQueuedCommands(host, host.selectedId, changed, removed);
  if (moved) {
    host.localCommand = undefined;
    safeLsRemove(host.sessionKey(`command:${host.selectedId}`));
    safeLsRemove(host.legacyCopilotSessionKey(`command:${host.selectedId}`));
  }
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
  const current = { ...edited, text };
  host.queuedCommands = host.queuedCommands.map((command) =>
    command === edited ? current : command,
  );
  storeQueuedCommands(host, edited.sessionId, [current]);
}
