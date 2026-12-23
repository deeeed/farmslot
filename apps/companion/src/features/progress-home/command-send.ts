// What happens to the words in the command bar once the operator sends them.
import type { Href } from 'expo-router';

import type { LeadMode, NativeSessionInfo } from '@farmslot/protocol';
import {
  commandIntent,
  leadEnded,
  type LeadSessions,
  mayBeTickets,
  ownedJiraKeys,
  type TicketRef,
} from '@farmslot/review-dispatch';

import { configurationProjectsQuery } from '../../hooks/useConfigurationProjects';
import { nativeSessionHref } from '../../lib/sessions-screen';

import { changeDraft, type CommandDraft, readDraft } from './command-draft';
import { keepOutcomes, readBatch } from './dispatch-batch';
import { homeConnection, messageOf, readNow } from './home-connection';
import { captureIdea } from './idea-actions';
import { confirmedLead, sendToChat, sendToCopilot } from './lead-delivery';

export type HomeSheet = 'fleet' | 'lead' | 'dispatch' | 'new-chat';

/** Where a send starts from: the farm, the lead on screen and the ways off the bar. */
export interface SendTo {
  farm: string;
  lead: LeadMode;
  sessions: LeadSessions;
  /** The lead's name on screen. */
  tag: string;
  /** The projects on screen are the gateway's, not a saved or failed read. */
  projectsKnown: boolean;
  /** Opens a screen, unless the operator has left Home meanwhile. */
  arrive: (href: Href) => boolean;
  openSheet: (sheet: HomeSheet) => void;
}

type DraftChange = Partial<CommandDraft>;

/** The draft once its words are with someone. */
const SENT: DraftChange = {
  text: '',
  mode: 'chat',
  picked: undefined,
  asMessage: false,
  started: undefined,
};

/** Runs one send. The words stay in the bar when it fails. */
export async function runSend(farm: string, task: () => Promise<DraftChange>): Promise<void> {
  if (readDraft(farm).busy || readBatch(farm).busy) return;
  changeDraft(farm, { busy: true, error: '', notice: undefined });
  let change: DraftChange;
  try {
    change = await task();
    if (change.text === '') keepOutcomes(farm, []);
  } catch (error) {
    change = { error: messageOf(error) };
  }
  changeDraft(farm, { ...change, busy: false });
}

export function pickTickets({ farm, openSheet }: SendTo, refs: readonly TicketRef[]): void {
  changeDraft(farm, { picked: refs });
  openSheet('dispatch');
}

const sentNotice = (name: string, href: Href): DraftChange => ({
  ...SENT,
  notice: { text: `Sent to ${name}.`, link: 'Open chat', href },
});

export async function sendToStarted(
  { arrive }: SendTo,
  session: NativeSessionInfo,
  text: string,
): Promise<DraftChange> {
  await sendToChat({ sessionId: session.id, executionNodeId: session.executionNodeId }, text);
  const href = nativeSessionHref(session);
  return arrive(href) ? SENT : sentNotice('the new chat', href);
}

/** `TEAM-7` alone is a ticket when a project here owns it, so it waits until they are known. */
async function ticketsIn(to: SendTo, text: string): Promise<readonly TicketRef[] | undefined> {
  if (to.projectsKnown || readDraft(to.farm).asMessage || !mayBeTickets(text)) return undefined;
  let projects;
  try {
    ({ projects } = await readNow(homeConnection(), configurationProjectsQuery));
  } catch (error) {
    throw new Error(`Whether ${text} is a ticket could not be read. Try again.`, { cause: error });
  }
  const now = commandIntent(text, ownedJiraKeys(projects));
  return now.kind === 'dispatch' ? now.refs : undefined;
}

/**
 * Plain words: to the new chat still waiting for them, whatever Lead Mode says since, else to the
 * lead the gateway has saved, or to a new chat when there is none.
 */
export async function sendWords(to: SendTo, text: string): Promise<DraftChange> {
  const { requireCurrent } = homeConnection();
  const found = await ticketsIn(to, text);
  if (found) {
    pickTickets(to, found);
    return {};
  }
  const { started } = readDraft(to.farm);
  if (started) return sendToStarted(to, started, text);
  const lead = await confirmedLead(to.lead);
  requireCurrent();
  if (lead.mode === 'off') {
    to.openSheet('new-chat');
    return {};
  }
  if (lead.mode === 'copilot') {
    await sendToCopilot(text);
    return to.arrive('/(tabs)/copilot') ? SENT : sentNotice('the Co-Pilot', '/(tabs)/copilot');
  }
  if (leadEnded(lead, to.sessions)) throw new Error(`${to.tag} has ended. Choose another lead.`);
  await sendToChat(lead, text);
  return sentNotice(
    to.tag,
    nativeSessionHref({ id: lead.sessionId, executionNodeId: lead.executionNodeId }),
  );
}

export async function captureWords(text: string): Promise<DraftChange> {
  const item = await captureIdea(text);
  return {
    ...SENT,
    notice: {
      text: `Captured “${item.title}”.`,
      link: 'Open idea',
      href: { pathname: '/roadmap/[id]', params: { id: item.id } },
    },
  };
}
