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

/** Why `run` cannot pause: only a monitor, a CI watch or a review step's fix wait can. */
export function runPauseRefusal(run: Pick<Run, 'status' | 'steps'>): string | undefined {
  if (run.status === 'monitoring' || run.status === 'ci-watching') return undefined;
  // A resumed review launches its reviewer under the new generation while the paused one keeps
  // running; an operator review replay stops that reviewer before starting a replacement.
  if (run.status === 'reviewing')
    return 'cannot be paused in status: reviewing; replay the review step to replace its reviewer';
  if (run.status !== 'fixing') return `cannot be paused in status: ${run.status}`;
  return run.steps.some((step) => step.name === S.REVIEW && step.status === 'running')
    ? undefined
    : 'cannot be paused in status: fixing without a running review step';
}
