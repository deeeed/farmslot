// Hands a message to whoever Lead Mode names.
import {
  type CopilotStartResult,
  type LeadMode,
  Methods,
  type NativeSessionSendResult,
} from '@farmslot/protocol';
import { nativeHistoryQuery } from '@farmslot/protocol/client-cache';
import { createLeadMessageSender, type LeadMessageTarget } from '@farmslot/review-dispatch';

import { operatorPrefs, readOperatorPrefs } from '../../lib/operator-prefs';
import { getResourceNativeOwnerId } from '../../lib/resource-cache';
import { useFeatureFlagsStore } from '../../store/feature-flags';

import { homeConnection, readNow } from './home-connection';

const SEND_TIMEOUT_MS = 30_000;

const deliver = createLeadMessageSender(
  () => `mobile-lead-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

/** Sends one message to a chat and waits until the chat took it. */
export async function sendToChat(target: LeadMessageTarget, text: string): Promise<void> {
  const connection = homeConnection();
  await deliver(
    {
      farm: connection.farm,
      send: async (to, commandId, words) => {
        const { state } = await connection.client.request<NativeSessionSendResult>(
          Methods.NATIVE_SESSION_SEND,
          { ...to, commandId, text: words },
          SEND_TIMEOUT_MS,
        );
        return state;
      },
      receipts: async (to) => {
        const owner = getResourceNativeOwnerId();
        if (!owner) return [];
        return (await readNow(connection, nativeHistoryQuery(to, owner))).commands;
      },
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    },
    target,
    text,
  );
}

/** Sends to the Co-Pilot, whose chat starts only now when it had none. */
export async function sendToCopilot(text: string): Promise<void> {
  if (!useFeatureFlagsStore.getState().flags.copilot)
    throw new Error('The Co-Pilot is turned off in Settings. Pin a chat in Lead Mode instead.');
  const { client, requireCurrent } = homeConnection();
  const { nativeSession } = await client.request<CopilotStartResult>(
    Methods.COPILOT_START,
    {},
    null,
  );
  requireCurrent();
  if (!nativeSession) throw new Error('The Co-Pilot did not start. Open it to see why.');
  await sendToChat(
    { sessionId: nativeSession.id, executionNodeId: nativeSession.executionNodeId },
    text,
  );
}

/**
 * The saved Lead Mode, for a message about to go there. A phone that just signed in shows the
 * default until the gateway answers, and nothing may be sent, or woken, on that guess.
 */
export async function confirmedLead(shown: LeadMode): Promise<LeadMode> {
  await operatorPrefs.sync();
  if (operatorPrefs.syncError) await operatorPrefs.hydrate();
  const lead = readOperatorPrefs()['lead.mode'];
  if (JSON.stringify(lead) !== JSON.stringify(shown))
    throw new Error('Lead Mode was still loading. Check who gets the message, then send it.');
  return lead;
}
