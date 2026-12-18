import { PipelineSteps as S, type Run, type RunStatus } from '@farmslot/protocol';

/** Pipeline entry and restart recovery share the same status projection. */
export const STEP_TO_STATUS: Readonly<Record<string, RunStatus>> = {
  [S.GRADE]: 'grading',
  [S.WRITE_TASK]: 'writing-task',
  [S.FIND_SLOT]: 'slot-finding',
  [S.PREPARE]: 'preparing',
  [S.DISPATCH]: 'dispatching',
  [S.MONITOR]: 'monitoring',
  [S.REVIEW]: 'reviewing',
  [S.HUMAN_GATE]: 'human-gating',
  [S.FINALIZE]: 'completing',
  [S.COMPLETE]: 'completing',
  [S.CI_WATCH]: 'ci-watching',
};

/**
 * Steps a paused run resumes by re-entering. The review step owns its worker-fix wait:
 * re-entering it consumes the retained fix signal or re-arms the wait, as restart recovery does.
 */
export const RESUMABLE_STEPS: ReadonlySet<string> = new Set([S.MONITOR, S.CI_WATCH, S.REVIEW]);

/**
 * Why `run` cannot pause: only a monitor, a CI watch, a review step's reviewer or its fix wait can.
 * Pausing a review leaves its reviewer running; `run resume` re-attaches to it, and an operator
 * `replayStep("review")` stops it and starts a replacement.
 */
export function runPauseRefusal(run: Pick<Run, 'status' | 'steps'>): string | undefined {
  if (run.status === 'monitoring' || run.status === 'ci-watching' || run.status === 'reviewing')
    return undefined;
  if (run.status !== 'fixing') return `cannot be paused in status: ${run.status}`;
  return run.steps.some((step) => step.name === S.REVIEW && step.status === 'running')
    ? undefined
    : 'cannot be paused in status: fixing without a running review step';
}
