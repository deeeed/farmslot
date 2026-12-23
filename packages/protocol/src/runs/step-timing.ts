import { isTerminalRunStatus, type Run, type RunStep } from '../contracts/runs.js';

export interface RunElapsedTimeView {
  label: string;
  live: boolean;
}

/** Compact wall time for the metadata line in both run lists; a replayed run counts its latest replay. */
export function runElapsedTimeView(
  run: Pick<
    Run,
    | 'status'
    | 'startedAt'
    | 'replayStartedAt'
    | 'createdAt'
    | 'completedAt'
    | 'statusChangedAt'
    | 'updatedAt'
    | 'steps'
  >,
  nowMs = Date.now(),
): RunElapsedTimeView {
  const live = !isTerminalRunStatus(run.status);
  const end = live ? nowMs : Date.parse(run.completedAt ?? run.statusChangedAt ?? run.updatedAt);
  const start = Date.parse(run.replayStartedAt ?? run.startedAt ?? run.createdAt);
  const minutes = (ms: number) => {
    const value = Math.floor(Math.max(0, ms) / 60000);
    return value < 60 ? `${value}m` : `${Math.floor(value / 60)}h ${value % 60}m`;
  };
  const total = `${minutes(end - start)} total`;
  const current = live
    ? run.steps.find((step) => step.status === 'running' && step.startedAt)
    : null;
  const stepName = current?.name
    .replace(/^(?:pre|post)-gate-publication-review-active$/, 'review')
    .replace(/^(?:pre|post)-gate-publication-review-fix$/, 'fix');
  return {
    live,
    label: current?.startedAt
      ? `${total} · ${stepName} ${minutes(nowMs - Date.parse(current.startedAt))}`
      : total,
  };
}

/** Dispatch-queue wait before the run existed: queue item creation to run creation. */
export function runDispatchQueueWaitMs(
  run: Pick<Run, 'queuedAt' | 'createdAt'>,
): number | undefined {
  if (!run.queuedAt) return undefined;
  const ms = Date.parse(run.createdAt) - Date.parse(run.queuedAt);
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

/**
 * Queue time so far, counting a wait that is still open on a running step. A
 * step that ended (a cancelled run, say) with a wait open counts only what was
 * recorded.
 */
export function runStepQueuedMs(step: RunStep, nowMs = Date.now()): number {
  const sinceMs =
    step.status === 'running' && step.queuedSince ? Date.parse(step.queuedSince) : NaN;
  return (step.queuedMs ?? 0) + (Number.isFinite(sinceMs) ? Math.max(0, nowMs - sinceMs) : 0);
}

/** The step with its open wait, if any, closed into `queuedMs`: for a step that stops running. */
export function closeStepWait(step: RunStep, nowMs = Date.now()): RunStep {
  const sinceMs = step.queuedSince ? Date.parse(step.queuedSince) : NaN;
  if (!Number.isFinite(sinceMs)) return step;
  return {
    ...step,
    queuedMs: (step.queuedMs ?? 0) + Math.max(0, nowMs - sinceMs),
    queuedSince: undefined,
  };
}

/**
 * Time a step spent working: its duration (elapsed while running) minus the
 * waits inside it. The first step's dispatch-queue wait lies before its
 * `startedAt`, so it is not taken out of the duration.
 */
export function runStepExecutionMs(
  run: Pick<Run, 'queuedAt' | 'createdAt' | 'steps'>,
  step: RunStep,
  nowMs = Date.now(),
): number | undefined {
  const spanMs =
    step.durationMs ??
    (step.status === 'running' && step.startedAt ? nowMs - Date.parse(step.startedAt) : NaN);
  if (!Number.isFinite(spanMs)) return undefined;
  const beforeStartMs = run.steps[0]?.name === step.name ? (runDispatchQueueWaitMs(run) ?? 0) : 0;
  return Math.max(0, spanMs - Math.max(0, runStepQueuedMs(step, nowMs) - beforeStartMs));
}
