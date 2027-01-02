// The message a parent gets about the end of a child's turn.
import type { NativeSessionObservableWork, NativeSessionSummary } from '@farmslot/protocol';

import { CHILD_STALL_MS } from './child-rollup.js';
import { type ChildSession, childSessionMessage } from './child-session-message.js';

export type ChildOutcome = 'idle' | 'failed' | 'closed';
export type ChildNews = ChildOutcome | 'stalled';
type SettledChild = ChildSession &
  Pick<NativeSessionSummary, 'state' | 'error'> & {
    lastTurnText?: string;
    lastTurnFailed?: true;
    observableWork?: NativeSessionObservableWork;
  };

const ERROR_MAX = 180;
const PRS_MAX = 3;

function workProgress(work: NativeSessionObservableWork | undefined): string | undefined {
  if (!work) return undefined;
  const count = work.total === undefined ? '' : `${work.done ?? 0}/${work.total} `;
  const step = work.currentStep ? `, at "${work.currentStep}"` : '';
  const { ended } = work;
  const before = ended ? `. Last finished: "${ended.title}" (${ended.state})` : '';
  return `Work: ${count}${work.state}${step}${before}`;
}

const VERDICT: Readonly<Record<ChildNews, string>> = {
  idle: 'finished its turn without reporting to you',
  failed: 'failed during its turn',
  closed: 'was closed during its turn',
  stalled: `has been idle for ${CHILD_STALL_MS / 60_000} minutes with its work still running, and no watch will wake it`,
};

export function formatSettlementMessage(
  child: SettledChild,
  outcome: ChildNews,
  prUrls: readonly string[] = [],
  notes: readonly string[] = [],
): string {
  const error = child.error?.replace(/\s+/gu, ' ').trim().slice(0, ERROR_MAX);
  const body = [
    notes.length && outcome === 'idle' ? 'finished its turn' : VERDICT[outcome],
    ...notes,
    outcome === 'failed' && error ? `Error: ${error}` : undefined,
    child.lastTurnText ? `Last message: "${child.lastTurnText}"` : undefined,
    workProgress(child.observableWork),
    prUrls.length ? `PRs: ${prUrls.slice(0, PRS_MAX).join(' ')}` : undefined,
  ];
  return childSessionMessage(child, outcome, body.filter(Boolean).join('. '));
}
