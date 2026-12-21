import {
  decisionNeedsOperator,
  isStaleReceiptSendBackHold,
  isTerminalRunStatus,
  type Run,
  runDisplayTitle,
} from '@farmslot/protocol';

/** A run's state as committed by one store write; observers never re-read a later state. */
export interface RunTransition {
  status: string;
  /** Archived, or removed from the live store. */
  archived: boolean;
  title?: string;
  /** The open decision an active run waits on a person for. */
  pendingDecision?: { type: string; title: string };
  /** `needs-decision` while the engine still answers its own hold: nobody is asked yet. */
  heldByEngine?: true;
}

/** An archived or finished run waits for nobody; its retrospective never blocks anything. */
export function runTransition(run: Run, archived = Boolean(run.archivedAt)): RunTransition {
  const base = { status: run.status, archived, title: runDisplayTitle(run).title };
  if (archived || isTerminalRunStatus(run.status)) return base;
  if (isStaleReceiptSendBackHold(run)) return { ...base, heldByEngine: true };
  const pending = run.decisions.find(
    (decision) => decision.type !== 'retrospective' && decisionNeedsOperator(decision),
  );
  if (!pending) return base;
  return { ...base, pendingDecision: { type: pending.type, title: pending.title } };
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
  deliver(run.id, runTransition(run));
}

export function notifyRunRemoved(runId: string): void {
  deliver(runId, { status: 'archived', archived: true });
}
