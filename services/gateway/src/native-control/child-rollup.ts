// Whether the end of a child's turn wakes its parent (ADR-079 section 5). It reads only what the
// host and `farmslot work` report, never the words of an agent.
import type { NativeSessionObservableWork } from '@farmslot/protocol';

/** How long a silent child may stay idle, with its work still running, before its parent hears. */
export const CHILD_STALL_MS = 30 * 60_000;

/**
 * When a silent child is read again, since its turn ended. A host answers from its last read of the
 * unit and refreshes it behind, so what the child wrote just before it stopped can show only now.
 */
export const QUIET_READS_MS: readonly number[] = [2_000, 20_000, 40_000, CHILD_STALL_MS];

export interface TurnEnd {
  outcome: 'idle' | 'failed' | 'closed';
  work?: NativeSessionObservableWork;
  /** The child sent its parent a message in this turn. */
  reported: boolean;
  /** The parent's own message is among the input this turn answers. */
  asked: boolean;
  /** The worker of a lead-driven run (ADR-088): each turn end waits on the lead. */
  leadDriven: boolean;
  /** `workNews` of what the parent last heard about. */
  told?: string;
}

export interface TurnRollup {
  /** `quiet`: work goes on, or the parent heard about its state before: only the board shows it. */
  parent: 'wake' | 'quiet' | 'reported';
  told?: string;
}

/** Names a block or an ending of a unit, which is told once. Work that goes on has none. */
function workNews(work: NativeSessionObservableWork | undefined): string | undefined {
  if (!work || work.state === 'queued' || work.state === 'running') return undefined;
  if (work.state !== 'blocked') return `${work.id} ${work.state}`;
  // Another question, or a block at another point of the plan, is another block.
  return JSON.stringify([work.id, work.done, work.currentStep, work.ask?.text]);
}

export function turnRollup({
  outcome,
  work,
  reported,
  asked,
  leadDriven,
  told,
}: TurnEnd): TurnRollup {
  const news = workNews(work);
  const rollup = (parent: TurnRollup['parent']): TurnRollup => ({ parent, told: news });
  if (reported) return rollup('reported');
  if (outcome !== 'idle' || asked || leadDriven || !work) return rollup('wake');
  return rollup(!news || news === told ? 'quiet' : 'wake');
}
