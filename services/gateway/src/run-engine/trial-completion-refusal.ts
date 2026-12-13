// What a blind trial keeps before its refused completion frees the slot.
import { isDeepStrictEqual } from 'node:util';

import type { RetainedTrialEvidence, Run } from '@farmslot/protocol';

import { freezeBlindTrialFirstOutput } from '../evals/blind-trial.js';
import { captureRunOutput } from '../run-completion/output.js';
import { unretainedArtifacts } from '../run-completion/unretained-artifacts.js';
import { getRun } from '../runs/store.js';

/** The run's current retained output, when it keeps every byte the slot had. */
function retainedOutput(run: Run | undefined): RetainedTrialEvidence | undefined {
  const output = run?.output;
  const bundle = output?.artifactBundle;
  if (!output || !bundle || output.captureError) return undefined;
  if (unretainedArtifacts(output.retentionMissingData ?? []).length) return undefined;
  return {
    capturedAt: output.capturedAt,
    manifestDigest: output.manifestDigest,
    bundleDigest: bundle.bundleDigest,
  };
}

/**
 * Whether the output `evidence` was verified on is still the run's, and still keeps every byte.
 * A later capture (`run.refreshMirror` during a hold) may have replaced it with one that left
 * media on the slot: the slot is then the only copy again.
 */
export function trialEvidenceStillRetained(
  run: Run | undefined,
  evidence: RetainedTrialEvidence,
): boolean {
  return isDeepStrictEqual(retainedOutput(run), evidence);
}

/**
 * The retained output that keeps `runId`'s evidence safe outside its slot, when it is a blind
 * trial: the worker's artifacts, copied again from the slot since an earlier copy may have
 * failed and with every byte retained, and the frozen first output. Undefined for any other run,
 * and for a trial that could not keep them: its slot is then the only copy, so it stays held like
 * any refused completion.
 */
export async function trialEvidenceRetained(
  runId: string,
): Promise<RetainedTrialEvidence | undefined> {
  if (!getRun(runId)?.engineState?.evalExperiment?.blind) return undefined;
  try {
    await captureRunOutput(runId, true, true, { requireSourceArtifacts: true });
    // A snapshot capture resolves with media it could not fit left on the slot.
    const output = getRun(runId)?.output;
    if (!output) throw new Error('no output was captured');
    const missing = unretainedArtifacts(output.retentionMissingData ?? []);
    if (missing.length) throw new Error(`artifacts not retained: ${missing.join(', ')}`);
    const captured = retainedOutput(getRun(runId));
    if (!captured) throw new Error('no retained bundle was recorded');
    await freezeBlindTrialFirstOutput(runId);
    // A mirror refresh can commit another capture while the freeze runs.
    if (!trialEvidenceStillRetained(getRun(runId), captured))
      throw new Error('a later capture replaced the retained output');
    return captured;
  } catch (error) {
    console.warn(
      `[run-engine] trial ${runId.slice(0, 8)} keeps its slot after a refused completion; its evidence was not retained: ${(error as Error).message}`,
    );
    return undefined;
  }
}
