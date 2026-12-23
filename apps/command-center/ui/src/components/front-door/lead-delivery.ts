// Hands a Command Bar message to whoever Lead Mode names.
import {
  type CopilotStartResult,
  type LeadMode,
  Methods,
  type NativeCommandState,
  type NativeSessionSendResult,
  type NativeSessionTargetParams,
} from '@farmslot/protocol';
import { nativeHistoryQuery } from '@farmslot/protocol/client-cache';

import { gateway } from '../../gateway-client.js';
import { getResourceCache, getResourceNativeOwnerId } from '../../resource-cache.js';
import { openFullCopilot, setCopilotOverlayOpen } from '../app-shell/copilot-controller.js';
import { copilotOverlayAvailable } from '../app-shell/quick-actions-renderers.js';
import type { AppShellHost } from '../app-shell/types.js';
import { readFresh } from '../shared/read-current.js';

import { leadEnded, type LeadSessions } from './lead-mode-model.js';
import { requireSameFarm, sameFarm } from './same-farm.js';

/** The last message no chat confirmed. A chat takes one command ID once, so a retry repeats it. */
let unconfirmed: { sessionId: string; text: string; commandId: string } | undefined;

const RETRY = 'Sending it again will not repeat it.';

/** Waits between reads of a message its runner has not confirmed; a cold start takes seconds. */
const CONFIRM_AFTER_MS = [300, 700, 1_500, 3_000, 5_000];

type Target = Pick<NativeSessionTargetParams, 'sessionId' | 'executionNodeId'>;

/** Some runners confirm a message only after the send returned; the chat's receipts then say so. */
async function confirmedState(target: Target, commandId: string): Promise<NativeCommandState> {
  const cache = getResourceCache();
  const owner = getResourceNativeOwnerId();
  if (!cache || !owner) return 'unknown';
  const query = nativeHistoryQuery(target, owner);
  const current = sameFarm();
  for (const wait of CONFIRM_AFTER_MS) {
    await new Promise((resolve) => setTimeout(resolve, wait));
    const { commands } = await readFresh(cache, query, current, { rechecked: true });
    const state = commands.find((command) => command.commandId === commandId)?.state;
    if (state && state !== 'unknown') return state;
  }
  return 'unknown';
}

/** Sends one message to a chat, past its composer and draft. A busy chat queues it. */
export async function sendToChat(
  { sessionId, executionNodeId }: Target,
  text: string,
): Promise<void> {
  const target = { sessionId, executionNodeId };
  const commandId =
    unconfirmed?.sessionId === sessionId && unconfirmed.text === text
      ? unconfirmed.commandId
      : crypto.randomUUID();
  unconfirmed = { sessionId, text, commandId };
  let state: NativeCommandState;
  try {
    ({ state } = await gateway.request<NativeSessionSendResult>(Methods.NATIVE_SESSION_SEND, {
      ...target,
      commandId,
      text,
    }));
    if (state === 'unknown') state = await confirmedState(target, commandId);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}. ${RETRY}`, {
      cause: error,
    });
  }
  if (state === 'unknown') throw new Error(`The chat has not confirmed your message yet. ${RETRY}`);
  unconfirmed = undefined;
  if (state === 'failed') throw new Error('The chat refused the message.');
}

/** Sends to the Co-Pilot, whose chat starts only now when it had none, and shows it. */
async function sendToCopilot(shell: AppShellHost, text: string): Promise<void> {
  if (!shell.featureFlags.copilot)
    throw new Error('The Co-Pilot is turned off in Settings. Pin a chat in Lead Mode instead.');
  const current = sameFarm();
  const { nativeSession } = await gateway.request<CopilotStartResult>(
    Methods.COPILOT_START,
    {},
    { timeout: null },
  );
  requireSameFarm(current);
  if (!nativeSession) throw new Error('The Co-Pilot did not start. Open it to see why.');
  await sendToChat(
    { sessionId: nativeSession.id, executionNodeId: nativeSession.executionNodeId },
    text,
  );
  // On the Co-Pilot page, and with its drawer turned off, the page itself shows the answer.
  if (copilotOverlayAvailable(shell)) {
    setCopilotOverlayOpen(shell, true);
    shell.copilotDrawerTarget = 'primary';
  } else if (shell.route !== 'copilot') openFullCopilot(shell);
}

export async function sendToLead(
  shell: AppShellHost,
  lead: Exclude<LeadMode, { mode: 'off' }>,
  sessions: LeadSessions,
  text: string,
): Promise<void> {
  if (lead.mode === 'copilot') return sendToCopilot(shell, text);
  if (leadEnded(lead, sessions))
    throw new Error(`${lead.label ?? 'The pinned chat'} has ended. Choose another lead.`);
  await sendToChat(lead, text);
}
