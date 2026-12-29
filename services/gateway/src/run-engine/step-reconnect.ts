// step-reconnect.ts — Which pipeline steps wait for their execution node to reconnect.
import { PipelineSteps, type Run } from '@farmslot/protocol';

import { withNodeReconnectWait, withoutNodeReconnectWait } from '../fleet/node-rpc.js';

const WAITING_STEPS: ReadonlySet<string> = new Set([
  PipelineSteps.WRITE_TASK,
  PipelineSteps.PREPARE,
  PipelineSteps.DISPATCH,
  PipelineSteps.COMPLETE,
  PipelineSteps.FINALIZE,
  PipelineSteps.HUMAN_GATE,
]);

/** These steps handle a lost node themselves once the node has admitted their sources. */
function waitsForAdmissionOnly(run: Run, step: string): boolean {
  return (
    step === PipelineSteps.MONITOR ||
    (step === PipelineSteps.REVIEW && Boolean(run.engineState?.evalExperiment))
  );
}

/** Run `execute` inside `admit`, the step's source admission, waiting for the node where it may. */
export function withStepReconnectWait<T>(
  run: Run,
  step: string,
  admit: (execute: () => Promise<T>) => Promise<T>,
  execute: () => Promise<T>,
  assertCurrent: () => void,
): Promise<T> {
  if (waitsForAdmissionOnly(run, step))
    return withNodeReconnectWait(
      () => admit(() => withoutNodeReconnectWait(execute)),
      assertCurrent,
    );
  if (WAITING_STEPS.has(step)) return withNodeReconnectWait(() => admit(execute), assertCurrent);
  return admit(execute);
}
