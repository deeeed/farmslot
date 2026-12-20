import { type FSWatcher, watch } from 'node:fs';

import { ObservableWorkError, refused } from './errors.js';
import { isTerminalWorkState, type WorkSnapshot, type WorkState } from './schema.js';
import { readWorkUnit, unitDirectory } from './store.js';

// `wait`: block until a unit reaches a condition. A directory watch wakes it when work.json is
// renamed into place; a slow re-read covers filesystems whose watch misses events. Nothing is
// written and no lock is taken.

export interface WorkWaitCondition {
  /** Wait for this state. */
  until?: WorkState;
  /** Wait for any revision after this one. */
  sinceSeq?: number;
}

/** What held: a reply arrived, the question closed, or the named condition. */
export type WorkWaitOutcome = 'replied' | 'closed' | 'no-question' | 'reached';

export interface WorkWaitOptions {
  timeoutMs?: number;
  /** The fallback re-read interval. */
  pollMs?: number;
}

export interface WorkWaitResult {
  snapshot: WorkSnapshot;
  outcome: WorkWaitOutcome;
}

const DEFAULT_POLL_MS = 2_000;

/**
 * The outcome once `snapshot` meets the condition, null while it may still, or a conflict when it
 * never can: a terminal snapshot is final.
 */
export function waitOutcome(
  snapshot: WorkSnapshot,
  condition: WorkWaitCondition,
  askedAt?: number,
): WorkWaitOutcome | null {
  const { until, sinceSeq } = condition;
  if (until !== undefined || sinceSeq !== undefined) {
    const stateHolds = until === undefined || snapshot.state === until;
    const seqHolds = sinceSeq === undefined || snapshot.seq > sinceSeq;
    if (stateHolds && seqHolds) return 'reached';
    if (isTerminalWorkState(snapshot.state))
      throw refused(`the unit ended ${snapshot.state} at seq ${snapshot.seq}; it will not change`, {
        id: snapshot.id,
        currentSeq: snapshot.seq,
      });
    return null;
  }
  if (snapshot.ask?.reply !== undefined) return 'replied';
  if (snapshot.ask) return null;
  return askedAt === undefined ? 'no-question' : 'closed';
}

export async function waitForWorkUnit(
  root: string,
  id: string,
  condition: WorkWaitCondition,
  options: WorkWaitOptions = {},
): Promise<WorkWaitResult> {
  const directory = unitDirectory(root, id);
  const first = readWorkUnit(root, id).snapshot;
  const askedAt = first.ask ? first.seq : undefined;
  const ready = waitOutcome(first, condition, askedAt);
  if (ready) return { snapshot: first, outcome: ready };
  return new Promise((resolve, reject) => {
    let watcher: FSWatcher | undefined;
    const timers: NodeJS.Timeout[] = [];
    const finish = (settle: () => void) => {
      watcher?.close();
      for (const timer of timers) clearTimeout(timer);
      settle();
    };
    let last = first;
    const check = () => {
      try {
        last = readWorkUnit(root, id).snapshot;
        const outcome = waitOutcome(last, condition, askedAt);
        if (outcome) finish(() => resolve({ snapshot: last, outcome }));
      } catch (error) {
        finish(() => reject(error));
      }
    };
    // Rename events arrive for temp files and work.json alike; each one costs one small read.
    watcher = watch(directory, { persistent: true }, check);
    watcher.on('error', () => {
      // The re-read below still notices changes; a watch is only the fast path.
      watcher?.close();
      watcher = undefined;
    });
    timers.push(setInterval(check, options.pollMs ?? DEFAULT_POLL_MS));
    if (options.timeoutMs !== undefined)
      timers.push(
        setTimeout(
          () =>
            finish(() =>
              reject(
                new ObservableWorkError(
                  'timeout',
                  `still waiting after ${options.timeoutMs} ms; nothing changed that was awaited`,
                  { id, currentSeq: last.seq },
                ),
              ),
            ),
          options.timeoutMs,
        ),
      );
    // A write between the first read and the watch would otherwise wait for the next poll.
    check();
  });
}
