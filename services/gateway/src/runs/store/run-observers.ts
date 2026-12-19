/** Wakeups for gateway-internal observers of run store transitions; consumers re-read the run. */
const observers = new Set<(runId: string) => void>();

export function observeRunChanges(observer: (runId: string) => void): () => void {
  observers.add(observer);
  return () => {
    observers.delete(observer);
  };
}

/** Deferred so an observer never runs inside the store mutation that triggered it. */
export function notifyRunChanged(runId: string): void {
  if (observers.size === 0) return;
  queueMicrotask(() => {
    for (const observer of [...observers]) observer(runId);
  });
}
