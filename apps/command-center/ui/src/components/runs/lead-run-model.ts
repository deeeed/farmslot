import {
  isTerminalRunStatus,
  type LeadDrivenRunState,
  leadDrivenState,
  type Run,
  type RunLeadReview,
} from '@farmslot/protocol';
import { formatDuration } from '@farmslot/protocol/format';

export interface LeadRunView {
  headline: string;
  onLead: boolean;
  turns: number;
  steers: number;
  /** Finished waits plus the current one. */
  leadWaitMs: number;
  lastInput?: string;
  leadHref?: string;
  reviews: RunLeadReview[];
  close?: NonNullable<LeadDrivenRunState['close']>;
  closeFacts: string[];
}

const waitedFor = (since: string | undefined, now: number) => {
  const ms = now - Date.parse(since ?? '');
  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
};

function closeFacts(close: NonNullable<LeadDrivenRunState['close']>): string[] {
  const { branch, headSha, discardedSha, branchKept, prRef, unsavedWork } = close;
  const on = branch ? `Branch ${branch}` : 'The branch';
  return [
    ...(prRef ? [`Pull request ${prRef}`] : []),
    discardedSha
      ? `${on} was discarded. Its last commit was ${discardedSha}.`
      : `${on} was ${branchKept ? 'kept' : 'removed'}${headSha ? ` at ${headSha}` : ''}.`,
    ...(unsavedWork === 'keep' ? ['Unsaved work was kept.'] : []),
  ];
}

/** Null for a run no lead drives. */
export function leadRunView(
  run: Pick<Run, 'status' | 'engineState' | 'completedAt'>,
  now: number,
): LeadRunView | null {
  const lead = leadDrivenState(run);
  if (!lead) return null;
  const { close, leadSession, lastSpeaker } = lead;
  const ended = Boolean(close?.closedAt) || isTerminalRunStatus(run.status);
  const until = ended ? Date.parse(close?.closedAt ?? run.completedAt ?? '') : now;
  const onLead = !ended && lead.waitingOn === 'lead';
  const waited = waitedFor(lead.waitingSince, until);
  const since = waited >= 1000 ? ` for ${formatDuration(waited)}` : '';
  const headline = close?.closedAt
    ? close.outcome === 'pr'
      ? 'Closed with a pull request'
      : 'Closed without a pull request'
    : ended
      ? `Run ${run.status}`
      : close
        ? 'Closing'
        : onLead
          ? `Waiting on the lead${since}`
          : `The worker has the turn${since}`;
  return {
    headline,
    onLead,
    turns: lead.turnCount ?? 0,
    steers: lead.steerCount ?? 0,
    leadWaitMs: (lead.leadWaitMs ?? 0) + (lead.waitingOn === 'lead' ? waited : 0),
    ...(lastSpeaker
      ? {
          lastInput: `Last input from ${lastSpeaker.label} at ${new Date(lastSpeaker.at).toLocaleString()}`,
        }
      : {}),
    ...(leadSession
      ? {
          leadHref: `#native?sessionId=${encodeURIComponent(leadSession.sessionId)}&executionNodeId=${encodeURIComponent(leadSession.executionNodeId)}`,
        }
      : {}),
    reviews: [...(lead.reviews ?? [])].reverse(),
    ...(close ? { close } : {}),
    closeFacts: close?.closedAt ? closeFacts(close) : [],
  };
}
