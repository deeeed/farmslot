import type { Run } from '@farmslot/protocol';

import {
  DeterministicGateBlockedError,
  validateDeterministicChecksForRun,
} from '../tasks/worker-terminal-contract.js';

const UNPROVEN = new Set(['acceptance-incomplete', 'evidence-policy-unsatisfied']);

/**
 * The COMPLETE refusals that still stand for a self-blocked worker. The verdicts and proof it never
 * got to do not. A missing receipt for the local CI step does not either, while its frozen first
 * output and its checkout are both still the trial's base: it stopped ahead of that step.
 */
export async function reasonsBlockedWorkerOwes<T extends { code: string }>(
  run: Run,
  reasons: readonly T[],
): Promise<T[]> {
  const owed = reasons.filter(({ code }) => !UNPROVEN.has(code));
  const blind = run.engineState?.evalExperiment?.blind;
  const first = blind?.firstOutput;
  if (
    !owed.some(({ code }) => code === 'deterministic-missing') ||
    !first ||
    first.patchId ||
    first.headSha !== blind.baseSha
  )
    return owed;
  try {
    await validateDeterministicChecksForRun(run, first.headSha);
  } catch (error) {
    // The checkout changed, or a check other than the unreached one is owed: every reason stands.
    if (error instanceof DeterministicGateBlockedError) return owed;
    throw error;
  }
  return owed.filter(({ code }) => code !== 'deterministic-missing');
}
