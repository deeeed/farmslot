export const SNAPSHOT_INTERVAL_MS = 1_000;

/**
 * Captures at most once per interval with one request in flight, until `signal` aborts. A slow
 * capture lowers the rate; it never overlaps the next one.
 */
export async function runSnapshotLoop<T>(
  capture: () => Promise<T>,
  show: (result: T) => void,
  signal: AbortSignal,
  intervalMs = SNAPSHOT_INTERVAL_MS,
): Promise<void> {
  while (!signal.aborted) {
    const startedAt = Date.now();
    const result = await capture();
    if (signal.aborted) return;
    show(result);
    await wait(intervalMs - (Date.now() - startedAt), signal);
  }
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    signal.addEventListener('abort', done);
  });
}
