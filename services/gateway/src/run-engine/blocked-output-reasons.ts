import type { Run, RunGatePrerequisiteReason } from '@farmslot/protocol';

import {
  DeterministicGateBlockedError,
  validateDeterministicChecksForRun,
} from '../tasks/worker-terminal-contract.js';

const LOCAL_CI = 'ci.local_check';
const UNPROVEN = new Set(['acceptance-incomplete', 'evidence-policy-unsatisfied']);

/**
 * The COMPLETE refusals that still stand for a self-blocked worker. The verdicts and proof it never
 * got to do not. A missing receipt for the local CI step does not either, while its frozen first
 * output and its checkout are both still the trial's base: it stopped ahead of that step.
 */
export async function reasonsBlockedWorkerOwes(
  run: Run,
  reasons: readonly RunGatePrerequisiteReason[],
): Promise<RunGatePrerequisiteReason[]> {
  const owed = reasons.filter(({ code }) => !UNPROVEN.has(code));
  const missing = owed.filter(({ code }) => code === 'deterministic-missing');
  const blind = run.engineState?.evalExperiment?.blind;
  const first = blind?.firstOutput;
  if (
    !missing.length ||
    missing.some(({ reference }) => reference !== LOCAL_CI) ||
    !first ||
    first.patchId ||
    first.headSha !== blind.baseSha
  )
    return owed;
  try {
    const checks = await validateDeterministicChecksForRun(run, first.headSha);
    // A slot reconfigured since those reasons were read may hold no task files and so report no
    // checks: only the same unreached steps, found again, are let go.
    const unreached = checks.filter(
      ({ reference, status }) => reference === LOCAL_CI && status === 'missing',
    );
    if (unreached.length !== missing.length) return owed;
  } catch (error) {
    // The checkout changed, or a check other than the unreached one is owed: every reason stands.
    if (error instanceof DeterministicGateBlockedError) return owed;
    throw error;
  }
  return owed.filter(({ code }) => code !== 'deterministic-missing');
}
