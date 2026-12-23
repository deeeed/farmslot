import {
  Events,
  type InteractiveCardReceipt,
  type NativeSessionCardReceiptsChangedPayload,
  type NativeSessionCardReceiptsResult,
} from '@farmslot/protocol';
import { CardReceiptSync } from '@farmslot/protocol/client-cache';

import { gateway } from '../gateway-client.js';
import { getResourceWorkspaceKey } from '../resource-cache.js';

import { ownPersistedCardReceipts, setSyncedCardReceipts } from './native-session-card-receipts.js';

interface SessionRef {
  id: string;
  executionNodeId?: string;
}

let bound: { workspace: string | undefined; sync: CardReceiptSync } | undefined;
let listening = false;

const targetOf = ({ id, executionNodeId }: SessionRef) => ({
  sessionId: id,
  executionNodeId: executionNodeId ?? 'local',
});

/** The receipts of the signed-in workspace. Another gateway or identity starts over. */
function workspaceReceipts(): CardReceiptSync {
  const workspace = getResourceWorkspaceKey();
  if (bound && (!workspace || !bound.workspace || bound.workspace === workspace)) {
    bound.workspace ??= workspace;
    return bound.sync;
  }
  const sync: CardReceiptSync = new CardReceiptSync({
    request: (method, params) => gateway.request<NativeSessionCardReceiptsResult>(method, params),
    localReceipts: ownPersistedCardReceipts,
    changed: () => {
      if (bound?.sync === sync) setSyncedCardReceipts(sync.synced);
    },
    failed: (error) => console.warn('[card-receipts] not synced with the gateway:', error),
  });
  const replaced = bound !== undefined;
  bound = { workspace, sync };
  if (replaced) setSyncedCardReceipts(sync.synced);
  return sync;
}

/** Keeps a shown session's receipts current for as long as its conversation streams. */
export function followSessionCardReceipts(
  session: SessionRef,
  subscriptionId: string | undefined,
): void {
  if (!subscriptionId) return;
  if (!listening) {
    listening = true;
    gateway.subscribe<NativeSessionCardReceiptsChangedPayload>(
      Events.NATIVE_SESSION_CARD_RECEIPTS_CHANGED,
      (payload) => workspaceReceipts().receive(payload),
    );
  }
  workspaceReceipts().follow(targetOf(session), subscriptionId);
}

/** Reads a session's receipts now. False when the gateway could not be asked. */
export function refreshCardReceipts(
  target: Parameters<CardReceiptSync['refresh']>[0],
): Promise<boolean> {
  return workspaceReceipts().refresh(target);
}

/** Sends a receipt settled in this browser; one still queued or dispatching stays here. */
export function shareCardReceipt(cardKey: string, receipt: InteractiveCardReceipt): void {
  void workspaceReceipts().push(cardKey, receipt);
}
