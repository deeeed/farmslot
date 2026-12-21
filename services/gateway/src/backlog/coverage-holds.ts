// Queued eval cells whose hosts could not say whether they hold the native build. Such a host may
// stay that way, so a cell waits before it is asked again and never overtakes a row not yet tried.

const COVERAGE_RETRY_MS = 5 * 60_000;

/** By row id; true while the cell waits, false once its retry is due. */
const deferred = new Map<string, boolean>();

/** Rows due now. Retries go last: probing many such cells outlasts their wait. */
export function withoutHeldCoverage<T extends { id: string }>(rows: T[]): T[] {
  const due = rows.filter((row) => !deferred.get(row.id));
  return [
    ...due.filter((row) => !deferred.has(row.id)),
    ...due.filter((row) => deferred.has(row.id)),
  ];
}

/** Holds a row, then calls `retry`; returns the cancel. Forgets rows that left the queue. */
export function holdCoverage(
  rowId: string,
  queued: readonly { id: string }[],
  retry: () => void,
): () => void {
  for (const id of deferred.keys()) if (!queued.some((row) => row.id === id)) deferred.delete(id);
  deferred.set(rowId, true);
  const timer = setTimeout(() => {
    if (deferred.has(rowId)) deferred.set(rowId, false);
    retry();
  }, COVERAGE_RETRY_MS);
  timer.unref();
  return () => {
    clearTimeout(timer);
    deferred.delete(rowId);
  };
}
