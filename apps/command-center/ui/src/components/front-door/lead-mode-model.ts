import { type LeadMode, MAX_LEAD_LABEL_LENGTH, type NativeSessionInfo } from '@farmslot/protocol';

export type LeadSessions = ReadonlyMap<string, NativeSessionInfo>;

const ENDED: ReadonlySet<NativeSessionInfo['state']> = new Set(['closing', 'closed', 'failed']);

/** Chats that can lead: the operator's own, still open, never a worker's run. */
export function leadCandidates(sessions: LeadSessions): NativeSessionInfo[] {
  return [...sessions.values()]
    .filter((session) => !session.workerManaged && !ENDED.has(session.state))
    .sort((a, b) => leadSessionLabel(a).localeCompare(leadSessionLabel(b)));
}

/** `lead @ node`, the way operators name a lead. */
export function leadSessionLabel(
  session: Pick<NativeSessionInfo, 'id' | 'name' | 'executionNodeId'>,
): string {
  return `${session.name?.trim() || `Chat ${session.id.slice(0, 8)}`} @ ${session.executionNodeId}`;
}

export function pinnedLead(session: NativeSessionInfo): LeadMode {
  return {
    mode: 'pinned',
    executionNodeId: session.executionNodeId,
    sessionId: session.id,
    label: leadSessionLabel(session).slice(0, MAX_LEAD_LABEL_LENGTH),
  };
}

export function findLead(lead: LeadMode, sessions: LeadSessions): NativeSessionInfo | undefined {
  if (lead.mode !== 'pinned') return undefined;
  return [...sessions.values()].find(
    (session) => session.id === lead.sessionId && session.executionNodeId === lead.executionNodeId,
  );
}

/** Whether the pinned chat is known to have ended. A list that has not loaded says nothing. */
export function leadEnded(lead: LeadMode, sessions: LeadSessions): boolean {
  const session = findLead(lead, sessions);
  return session !== undefined && ENDED.has(session.state);
}

export interface LeadView {
  /** The mode tag of the Command Bar and the top bar. */
  tag: string;
  /** What a plain message does. */
  route: string;
  submit: string;
  placeholder: string;
}

/** `awake`: the Co-Pilot has a live chat, so the next message wakes nothing. */
export function leadView(lead: LeadMode, sessions: LeadSessions, awake: boolean): LeadView {
  const more = 'paste Jira keys or PR URLs, /idea, or > for a shell';
  if (lead.mode === 'off')
    return {
      tag: 'Lead Off',
      route: 'A message starts a new chat',
      submit: 'New Chat',
      placeholder: `Opening message for a new chat, ${more}`,
    };
  if (lead.mode === 'pinned') {
    const session = findLead(lead, sessions);
    const label = session ? leadSessionLabel(session) : (lead.label ?? 'Pinned chat');
    return {
      tag: label,
      route: leadEnded(lead, sessions)
        ? `${label} has ended. Choose another lead.`
        : `Messages go to ${label}`,
      submit: 'Send to lead',
      placeholder: `Message ${label}, ${more}`,
    };
  }
  return {
    tag: awake ? 'Co-Pilot' : 'Co-Pilot · $0 idle',
    route: awake ? 'Messages go to the Co-Pilot' : 'The Co-Pilot wakes on your first message',
    submit: awake ? 'Send' : 'Wake & send',
    placeholder: `Message the Co-Pilot, ${more}`,
  };
}
