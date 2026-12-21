// What the monitor step keeps of a worker's output before the run moves on or its slot is released.
import { extractAndPersistSessionCost } from '../run-completion/orchestrator.js';
import { captureRunOutput, failRunOutputCapture } from '../run-completion/output.js';

import type { PostDispatchStepContext } from './post-dispatch-steps.js';

/** Copies the worker's output off the slot; false when the step no longer owns the run. */
export async function retainMonitorOutput(
  runId: string,
  canSettle: () => boolean,
  capture: typeof captureRunOutput = captureRunOutput,
): Promise<boolean> {
  try {
    await capture(runId, true, true);
  } catch (error) {
    if (!canSettle()) return false;
    // Preserve the worker's outcome; a failed transfer is separately visible
    // and retryable through run.refreshMirror, never an empty success card.
    failRunOutputCapture(runId, error, true);
  }
  return canSettle();
}

/**
 * Keeps what a lost blind worker left: its artifacts, then its session usage, which no later step
 * reads. The trial's first output is not frozen: a killed worker's diff is not a measurement, and
 * a replay would be judged on it.
 */
export async function retainLostWorkerOutput(
  runId: string,
  canSettle: () => boolean,
  context: Pick<PostDispatchStepContext, 'captureEvalWorkerOutput' | 'extractEvalWorkerCost'>,
): Promise<boolean> {
  if (!(await retainMonitorOutput(runId, canSettle, context.captureEvalWorkerOutput))) return false;
  await (context.extractEvalWorkerCost ?? extractAndPersistSessionCost)(runId);
  return canSettle();
}
