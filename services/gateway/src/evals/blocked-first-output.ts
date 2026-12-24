import { PipelineSteps, type Run, type RunMetrics } from '@farmslot/protocol';

/** Monitor output that carries the reason a blind eval worker blocked its own first output. */
export const EVAL_WORKER_BLOCKED_OUTPUT = 'evalWorkerBlocked';

/** The reason a blind eval worker gave when it blocked its own first output. */
export function evalWorkerBlockedReason(run: Pick<Run, 'steps'>): string | undefined {
  const reason = run.steps.find(({ name }) => name === PipelineSteps.MONITOR)?.outputs?.[
    EVAL_WORKER_BLOCKED_OUTPUT
  ];
  return typeof reason === 'string' ? reason : undefined;
}

const UNPROVEN = new Set(['acceptance-incomplete', 'evidence-policy-unsatisfied']);

/**
 * Whether a COMPLETE refusal only names what a self-blocked worker never got to. Its verdicts and
 * proof always are. A missing CI receipt is while its frozen first output is still the trial's
 * base: the worker stopped ahead of the step that records one. A failed, stale or interrupted
 * receipt still refuses, and so does a missing one once there is a contribution.
 */
export function neverOwedByBlockedWorker(run: Pick<Run, 'engineState'>, code: string): boolean {
  if (UNPROVEN.has(code)) return true;
  const blind = run.engineState?.evalExperiment?.blind;
  const first = blind?.firstOutput;
  return (
    code === 'deterministic-missing' &&
    first !== undefined &&
    !first.patchId &&
    first.headSha === blind?.baseSha
  );
}

/** A judged trial, or one whose project disabled the judge, within the fix turns it opted in to. */
export function evalJudgeCompleted(
  run: Pick<Run, 'engineState'>,
  result: { skipped?: boolean; reason?: string; verdict?: string; retryCount: number },
): boolean {
  if (result.skipped) return result.reason === 'disabled-for-project';
  return (
    (result.verdict === 'pass' || result.verdict === 'issues') &&
    result.retryCount <= (run.engineState?.evalExperiment?.reviewMaxRetries ?? 0)
  );
}

/** A finished eval trial without a judge verdict is not a successful task. */
export function completedRunOutcome(
  run: Pick<Run, 'steps'> & Partial<Pick<Run, 'engineState'>>,
): NonNullable<RunMetrics['outcome']> {
  if (evalWorkerBlockedReason(run)) return 'partial';
  const review = run.steps.find(({ name }) => name === PipelineSteps.REVIEW)?.outputs;
  if (run.engineState?.evalExperiment && review?.skipped === true) return 'unjudged';
  return 'success';
}
