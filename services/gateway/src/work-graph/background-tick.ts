/**
 * Periodic background ticker for active work graphs (ADR-075).
 *
 * Extracted from `store.ts` so the background polling loop stays isolated and
 * cleanly testable while keeping `store.ts` re-exporting the exact same API.
 */

export const DEFAULT_WORK_GRAPH_BACKGROUND_TICK_MS = 120_000;

export interface WorkGraphBackgroundTickOptions {
  intervalMs?: number;
  hasActiveGraphs?: () => boolean;
  tick?: () => Promise<unknown>;
  onError?: (error: unknown) => void;
}

export interface WorkGraphBackgroundTickHandle {
  readonly intervalMs: number;
  stop(): void;
}

export function createWorkGraphBackgroundTicker(
  defaults: {
    hasActiveGraphs: () => boolean;
    tick: () => Promise<unknown>;
  },
  options: WorkGraphBackgroundTickOptions = {},
): WorkGraphBackgroundTickHandle {
  const envMs = Number(process.env.FARMSLOT_WORK_GRAPH_TICK_MS);
  const intervalMs =
    options.intervalMs ??
    (Number.isFinite(envMs) && envMs >= 1_000 ? envMs : DEFAULT_WORK_GRAPH_BACKGROUND_TICK_MS);
  const checkActive = options.hasActiveGraphs ?? defaults.hasActiveGraphs;
  const runTick = options.tick ?? defaults.tick;
  const onError =
    options.onError ??
    ((error: unknown) => {
      console.error(
        `[work-graph] periodic background tick failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });

  let stopped = false;
  let inFlight = false;
  const timer = setInterval(() => {
    if (stopped || inFlight) return;
    if (!checkActive()) return;
    inFlight = true;
    Promise.resolve()
      .then(() => runTick())
      .catch(onError)
      .finally(() => {
        inFlight = false;
      });
  }, intervalMs);
  timer.unref();

  return {
    intervalMs,
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
  };
}
