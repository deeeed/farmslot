import type { NativeCommandReceipt, NativeSessionEvent } from '@farmslot/protocol';
import { nativeCommandLockSettled, nativeMessageDropped } from '@farmslot/protocol/client-cache';
import { isNativeReceiptActivelyQueued } from '@farmslot/protocol/native-session-models/queued-followups';

import { safeLsRemove, safeLsSet } from '../../../utils/storage.js';

import type { NativeSessionViewState } from './native-session-view-state.js';
import type { LocalCommand } from './native-session-view-types.js';

type QueuedCommandsHost = Pick<NativeSessionViewState, 'queuedCommands' | 'sessionKey'>;

function persistQueuedCommands(host: QueuedCommandsHost, sessionId: string): void {
  const key = host.sessionKey(`queued:${sessionId}`);
  if (host.queuedCommands.length) safeLsSet(key, JSON.stringify(host.queuedCommands));
  else safeLsRemove(key);
}

/**
 * Moves the pending message into the queue once the host holds it there, so the composer can queue
 * the next one and the queued strip is its only bubble. A queued message leaves when it settles;
 * one the host dropped unsent returns its text to the composer (a card's reply does not).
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
  const localReceipt = local && receiptOf(local);
  const moved =
    local && local.generation === generation && isNativeReceiptActivelyQueued(localReceipt);
  const settled: NativeCommandReceipt[] = [];
  const returned: string[] = [];
  const kept = host.queuedCommands.filter((command) => {
    const receipt = receiptOf(command);
    if (!nativeCommandLockSettled(command, generation, receipt, events)) return true;
    if (receipt) settled.push(receipt);
    if (nativeMessageDropped(receipt) && command.origin !== 'card') returned.push(command.text);
    return false;
  });
  if (!moved && kept.length === host.queuedCommands.length) return;
  host.queuedCommands = moved ? [...kept, local] : kept;
  persistQueuedCommands(host, host.selectedId);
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
  host.queuedCommands = host.queuedCommands.map((command) =>
    command === edited ? { ...command, text } : command,
  );
  persistQueuedCommands(host, edited.sessionId);
}
