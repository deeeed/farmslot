// What a blind trial keeps before its refused completion frees the slot.
import { freezeBlindTrialFirstOutput } from '../evals/blind-trial.js';
import { captureRunOutput } from '../run-completion/output.js';
import { getRun } from '../runs/store.js';

/**
 * Whether `runId` is a blind trial whose evidence is safe outside its slot: the worker's
 * artifacts, copied again from the slot since an earlier copy may have failed, and the frozen
 * first output. False for any other run, and for a trial that could not keep them: its slot is
 * then the only copy, so it stays held like any refused completion.
 */
export async function trialEvidenceRetained(runId: string): Promise<boolean> {
  if (!getRun(runId)?.engineState?.evalExperiment?.blind) return false;
  try {
    await captureRunOutput(runId, true, true, { requireSourceArtifacts: true });
    await freezeBlindTrialFirstOutput(runId);
    return true;
  } catch (error) {
    console.warn(
      `[run-engine] trial ${runId.slice(0, 8)} keeps its slot after a refused completion; its evidence was not retained: ${(error as Error).message}`,
    );
    return false;
  }
}
