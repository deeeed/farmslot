import { type Run, runDisplayTitle } from '@farmslot/protocol';

/** A run's state as committed by one store write; observers never re-read a later state. */
export interface RunTransition {
  status: string;
  /** Archived, or removed from the live store. */
  archived: boolean;
  title?: string;
}

/** Observers indexed by run id, so a write to an unobserved run costs one map lookup. */
const observers = new Map<string, Set<(transition: RunTransition) => void>>();

export function observeRun(runId: string, observer: (t: RunTransition) => void): () => void {
  const set = observers.get(runId) ?? new Set();
  set.add(observer);
  observers.set(runId, set);
  return () => {
    set.delete(observer);
    if (set.size === 0 && observers.get(runId) === set) observers.delete(runId);
  };
}

/** Deferred so an observer never runs inside the store write that triggered it. */
function deliver(runId: string, transition: RunTransition): void {
  const set = observers.get(runId);
  if (!set) return;
  queueMicrotask(() => {
    for (const observer of [...set]) observer(transition);
  });
}

export function notifyRunChanged(run: Run): void {
  if (!observers.has(run.id)) return;
  const title = runDisplayTitle(run).title;
  deliver(run.id, { status: run.status, archived: Boolean(run.archivedAt), title });
}

export function notifyRunRemoved(runId: string): void {
  deliver(runId, { status: 'archived', archived: true });
}
