/**
 * A timer has no caller to take its error, and an uncaught one stops the host with every session.
 * A session whose journal failed refuses the timer's event; its runner's next event then stops it.
 */
export function reportTimerFailure(error: unknown): void {
  process.stderr.write(`Native session timer failed: ${String(error)}\n`);
}

export function onTimer(work: () => void): () => void {
  return () => {
    try {
      work();
    } catch (error) {
      reportTimerFailure(error);
    }
  };
}
