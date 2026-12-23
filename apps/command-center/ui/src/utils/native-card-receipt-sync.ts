import {
  Events,
  type InteractiveCardReceipt,
  type NativeSessionCardReceiptsChangedPayload,
  type NativeSessionCardReceiptsResult,
} from '@farmslot/protocol';
import { CardReceiptSync } from '@farmslot/protocol/client-cache';

import { gateway } from '../gateway-client.js';

import { ownPersistedCardReceipts, setSyncedCardReceipts } from './native-session-card-receipts.js';

const receipts = new CardReceiptSync({
  request: (method, params) => gateway.request<NativeSessionCardReceiptsResult>(method, params),
  localReceipts: ownPersistedCardReceipts,
  changed: () => setSyncedCardReceipts(receipts.synced),
  failed: (error) => console.warn('[card-receipts] not synced with the gateway:', error),
});
const admitted = new Set<string>();
let listening = false;

/**
 * Reads a session's gateway receipts once per admitted conversation subscription. The gateway
 * announces later changes to that subscription, so none falls between the read and the events.
 */
export function followSessionCardReceipts(
  session: { id: string; executionNodeId?: string },
  subscriptionId: string | undefined,
): void {
  if (!subscriptionId || admitted.has(subscriptionId)) return;
  admitted.add(subscriptionId);
  if (!listening) {
    listening = true;
    gateway.subscribe<NativeSessionCardReceiptsChangedPayload>(
      Events.NATIVE_SESSION_CARD_RECEIPTS_CHANGED,
      (payload) => receipts.receive(payload),
    );
  }
  void receipts.sync({
    sessionId: session.id,
    executionNodeId: session.executionNodeId ?? 'local',
  });
}

/** Sends a receipt settled in this browser; one still queued or dispatching stays here. */
export function shareCardReceipt(cardKey: string, receipt: InteractiveCardReceipt): void {
  void receipts.push(cardKey, receipt);
}
