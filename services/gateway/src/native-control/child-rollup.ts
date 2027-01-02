// Whether the end of a child's turn wakes its parent (ADR-079 section 5). It reads only what the
// host and `farmslot work` report, never the words of an agent.
import { isNativeSessionWorkOver, type NativeSessionObservableWork } from '@farmslot/protocol';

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
  /** `workNews` at the last turn end, absent before the first. */
  told?: readonly string[];
  /** When the turn started, by the clock of the child's host. */
  startedAt?: number;
}

export interface TurnRollup {
  /** `quiet`: work goes on, or the parent heard about its state before: only the board shows it. */
  parent: 'wake' | 'quiet' | 'reported';
  told: readonly string[];
}

const ending = ({ id, state }: Pick<NativeSessionObservableWork, 'id' | 'state'>): string =>
  `${id} ${state}`;

/** Names the block and the newest ending, each of which is told once. Work that goes on has none. */
function workNews(work: NativeSessionObservableWork | undefined): string[] {
  if (!work) return [];
  const { id, state, question, ended } = work;
  const news = ended ? [ending(ended)] : [];
  if (isNativeSessionWorkOver(state)) news.push(ending(work));
  // Another question is another block; without one, so is a block at another point of the plan.
  if (state === 'blocked')
    news.push(
      JSON.stringify(question ? [id, question] : [id, work.done, work.currentStep, work.ask?.text]),
    );
  return news;
}

export function turnRollup({
  outcome,
  work,
  reported,
  asked,
  leadDriven,
  told,
  startedAt = -Infinity,
}: TurnEnd): TurnRollup {
  const news = workNews(work);
  const rollup = (parent: TurnRollup['parent']): TurnRollup => ({ parent, told: news });
  if (reported) return rollup('reported');
  if (outcome !== 'idle' || asked || leadDriven || !work) return rollup('wake');
  // At the first turn end followed, a unit that ended before the turn is not news.
  const last = isNativeSessionWorkOver(work.state) ? work : work.ended;
  const old = last && last.updatedAt < startedAt ? [ending(last)] : [];
  return rollup(news.every((one) => (told ?? old).includes(one)) ? 'quiet' : 'wake');
}
