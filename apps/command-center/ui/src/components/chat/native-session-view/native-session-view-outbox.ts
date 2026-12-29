import {
  Methods,
  type NativeCommandReceipt,
  type NativeSessionReadResult,
  type NativeSessionSendResult,
} from '@farmslot/protocol';
import {
  nativeCommandLockSettled,
  nativeMessageDropped,
  nativeMessageShown,
} from '@farmslot/protocol/client-cache';
import {
  resolveNativeOutbox,
  undeliveredReceipt,
} from '@farmslot/protocol/native-session-models/queued-followups';

import { safeLsGet, safeLsRemove, safeLsSet } from '../../../utils/storage.js';

import {
  parseStoredLocalCommand,
  sessionStorageKeyForView,
  storedLocalCommand,
} from './native-session-view-model.js';
import {
  nativeSends,
  readStoredCommands,
  storeCommands,
} from './native-session-view-sent-commands.js';
import type { NativeSessionViewState } from './native-session-view-state.js';
import type { LocalCommand } from './native-session-view-types.js';

const STORAGE_UNAVAILABLE =
  'Browser storage is unavailable. Enable storage to preserve delivery receipts across refresh.';

const showsSession = (host: NativeSessionViewState, command: LocalCommand) =>
  host.selectedId === command.sessionId && host.selectedNodeId === command.executionNodeId;

/** The command's own storage keys: the view may have moved to a session on another node meanwhile. */
const commandKeys = (host: NativeSessionViewState, command: LocalCommand) => ({
  sessionKey: (suffix: string) =>
    showsSession(host, command)
      ? host.sessionKey(suffix)
      : sessionStorageKeyForView(
          {
            worker: host.worker,
            storageScope: host.storageScope,
            selectedNodeId: command.executionNodeId ?? 'local',
          },
          suffix,
        ),
});

/** Keeps a message before it is sent. False when the browser cannot store it. */
export function storePendingCommand(host: NativeSessionViewState, command: LocalCommand): boolean {
  if (!storeCommands(commandKeys(host, command), 'outbox', command.sessionId, [command]))
    return false;
  if (showsSession(host, command)) host.pendingCommands = [...host.pendingCommands, command];
  return true;
}

/** `storePendingCommand` for the open conversation, which says why nothing was sent. */
export function trackPendingCommand(host: NativeSessionViewState, command: LocalCommand): boolean {
  if (storePendingCommand(host, command)) return true;
  host.error = STORAGE_UNAVAILABLE;
  return false;
}

/** Restores the selected session's unsettled messages, taking over one an older version saved. */
export function loadPendingCommands(host: NativeSessionViewState): void {
  const { selectedId, selectedNodeId } = host;
  host.invalidDelivery = false;
  const keys = [host.sessionKey(`command:${selectedId}`)];
  if (host.fixedTarget) keys.push(host.legacyCopilotSessionKey(`command:${selectedId}`));
  const raw = keys.map((key) => safeLsGet(key)).find((value) => value !== null);
  if (raw) {
    const legacy = parseStoredLocalCommand(raw, selectedId, selectedNodeId);
    if (legacy.error) {
      host.invalidDelivery = true;
      host.error = legacy.error;
    } else if (
      legacy.command &&
      storeCommands(host, 'outbox', selectedId, [legacy.command], undefined, true)
    ) {
      keys.forEach(safeLsRemove);
    }
  }
  host.pendingCommands = readStoredCommands(host, 'outbox', selectedId).flatMap(
    (item) => storedLocalCommand(item, selectedId, selectedNodeId) ?? [],
  );
}

/** Sends a stored message once the session's earlier ones are answered. */
export async function deliverLocalCommand(
  host: NativeSessionViewState,
  command: LocalCommand,
): Promise<NativeSessionSendResult | undefined> {
  const { api } = host;
  const params = {
    sessionId: command.sessionId,
    executionNodeId: command.executionNodeId,
    commandId: command.commandId,
    text: command.text,
    ...(command.attachments?.length
      ? { attachments: command.attachments.map((att) => ({ attachmentId: att.attachmentId })) }
      : {}),
    ...(command.delivery ? { delivery: command.delivery } : {}),
    ...(host.worker ? { worker: host.workerControl } : {}),
  };
  // A first message can finish uploading after the reader opened another conversation.
  if (showsSession(host, command)) host.error = '';
  try {
    const lane = commandKeys(host, command).sessionKey(`outbox:${command.sessionId}`);
    return await nativeSends.run(lane, command.commandId, () =>
      api.request<NativeSessionSendResult>(Methods.NATIVE_SESSION_SEND, params),
    );
  } catch {
    // The send queue keeps the error; the message shows it with Retry and Dismiss.
    return undefined;
  } finally {
    // The same messages in a new list: their delivery state changed.
    if (showsSession(host, command)) host.pendingCommands = [...host.pendingCommands];
    host.schedule(0);
  }
}

function unconfirmedCommand(host: NativeSessionViewState, commandId: string) {
  const send = nativeSends.state(commandId);
  if (send && send.phase !== 'failed') return undefined;
  return host.pendingCommands.find((command) => command.commandId === commandId);
}

/** Sends an unconfirmed message again. The host answers a command it already has, never twice. */
export async function retryPendingCommand(
  host: NativeSessionViewState,
  commandId: string,
): Promise<void> {
  const command = unconfirmedCommand(host, commandId);
  if (!command || !host.connected || !host.inputAllowed) return;
  const delivery = host.deliver(command);
  host.pendingCommands = [...host.pendingCommands];
  await delivery;
}

/** Drops an unconfirmed message from this client. The host keeps it if it did arrive. */
export function dismissPendingCommand(host: NativeSessionViewState, commandId: string): void {
  const command = unconfirmedCommand(host, commandId);
  if (!command) return;
  removePendingCommands(host, new Set([commandId]));
  host.reconcileQueuedCardReceipts([undeliveredReceipt(command)]);
}

function removePendingCommands(host: NativeSessionViewState, removed: ReadonlySet<string>): void {
  storeCommands(host, 'outbox', host.selectedId, [], removed);
  for (const commandId of removed) nativeSends.forget(commandId);
  host.pendingCommands = host.pendingCommands.filter((item) => !removed.has(item.commandId));
}

/**
 * Releases each message the observed page settles. One the host failed without submitting, or that
 * never left this page, goes back to the composer (a card's reply does not).
 */
export function settlePendingCommands(
  host: NativeSessionViewState,
  page: NativeSessionReadResult,
  allowQueuedOrAccepted: boolean,
): void {
  const events = allowQueuedOrAccepted ? host.transcript.events : page.events;
  const removed = new Set<string>();
  const settled: NativeCommandReceipt[] = [];
  const returned: string[] = [];
  for (const command of host.pendingCommands) {
    const receipt = page.commands.find(
      (item) => item.commandId === command.commandId && item.generation === command.generation,
    );
    if (
      !(allowQueuedOrAccepted && (receipt?.queued || receipt?.accepted)) &&
      !nativeCommandLockSettled(command, page.session.generation, receipt, events)
    )
      continue;
    removed.add(command.commandId);
    if (receipt) settled.push(receipt);
    else if (!nativeMessageShown(events, command.commandId))
      settled.push(undeliveredReceipt(command));
    const unsent = nativeSends.unsent(command.commandId);
    if (command.text && command.origin !== 'card' && (unsent || nativeMessageDropped(receipt)))
      returned.push(command.text);
  }
  if (!removed.size) return;
  removePendingCommands(host, removed);
  host.reconcileQueuedCardReceipts(settled);
  if (!returned.length) return;
  host.draft = [...returned, host.draft.trim()].filter(Boolean).join('\n\n');
  safeLsSet(host.sessionKey(`draft:${host.selectedId}`), host.draft);
}

/** The messages the queued strip lists as on their way to the host. */
export function sessionOutbox(host: NativeSessionViewState) {
  return resolveNativeOutbox({
    session: host.session,
    commands: host.pendingCommands,
    receipts: host.receipts,
    events: host.transcript.events,
    sends: nativeSends,
  });
}

/** What the composer's footer reports: the newest message on its way, else the host's last one. */
export function lastSentReceipt(
  host: Pick<NativeSessionViewState, 'pendingCommands' | 'receipts'>,
) {
  const newest = host.pendingCommands.at(-1);
  return newest
    ? host.receipts.find((receipt) => receipt.commandId === newest.commandId)
    : host.receipts.at(-1);
}
