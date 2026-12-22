// Hands a Command Bar message to whoever Lead Mode names.
import {
  type LeadMode,
  Methods,
  type NativeSessionSendResult,
  type NativeSessionTargetParams,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { openFullCopilot, setCopilotOverlayOpen } from '../app-shell/copilot-controller.js';
import { shellLazyPanels } from '../app-shell/lazy-panels.js';
import { copilotOverlayAvailable } from '../app-shell/quick-actions-renderers.js';
import type { AppShellHost } from '../app-shell/types.js';

import { leadEnded, type LeadSessions } from './lead-mode-model.js';

/** Opens the Co-Pilot with this message; its chat starts only now, when it had none. */
async function sendToCopilot(shell: AppShellHost, text: string): Promise<void> {
  if (!shell.featureFlags.copilot)
    throw new Error('The Co-Pilot is turned off in Settings. Pin a chat in Lead Mode instead.');
  // On the Co-Pilot page, and with its drawer turned off, the page itself takes the message.
  const drawer = copilotOverlayAvailable(shell);
  if (drawer) {
    setCopilotOverlayOpen(shell, true);
    shell.copilotDrawerTarget = 'primary';
  } else if (shell.route !== 'copilot') openFullCopilot(shell);
  const loaded = await Promise.all([
    drawer ? shellLazyPanels.load('copilot-overlay-drawer') : true,
    shellLazyPanels.load('copilot'),
  ]);
  if (loaded.includes(false)) throw new Error('The Co-Pilot did not load. Try again.');
  await shell.updateComplete;
  const panel = document.querySelector<HTMLElementTagNameMap['chat-panel']>(
    drawer ? '.fa-copilot-overlay-drawer chat-panel' : 'chat-panel',
  );
  if (!panel) throw new Error('The Co-Pilot closed before your message reached it.');
  await panel.submitPrompt(text, undefined, 'general');
}

/** Sends one message to a chat. A busy chat queues it; one it refuses is an error. */
export async function sendToChat(target: NativeSessionTargetParams, text: string): Promise<void> {
  const { state } = await gateway.request<NativeSessionSendResult>(Methods.NATIVE_SESSION_SEND, {
    ...target,
    commandId: crypto.randomUUID(),
    text,
  });
  if (state === 'failed') throw new Error('The chat refused the message.');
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
  const { sessionId, executionNodeId } = lead;
  await sendToChat({ sessionId, executionNodeId }, text);
}
