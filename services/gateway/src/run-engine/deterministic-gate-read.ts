import {
  type DeterministicChecklistCheck,
  NodeLinkFailure,
  type RunGatePrerequisiteReason,
} from '@farmslot/protocol';

import { DeterministicGateBlockedError } from '../tasks/worker-terminal-contract.js';

import { errorChain, isRetryableTransientStepError } from './transient-step-retry.js';

/** Short enough for the RPCs that refresh a gate, long enough for a node command to close out. */
export const DETERMINISTIC_READ_RETRY_DELAYS_MS: readonly number[] = [250, 750, 2_000];

/**
 * The read runs a checker that changes nothing, so it can repeat after refusals a pipeline step
 * must not: the slot's lease or node changed under the command (`STALE_AUTHORITY`), or the
 * previous owner's command has not closed out (`RESOURCE_BUSY`), even without an `admitted` mark.
 */
function isTransientReadError(error: unknown): boolean {
  if (error instanceof DeterministicGateBlockedError) return false;
  return (
    isRetryableTransientStepError(error) ||
    errorChain(error).some(
      (item) =>
        item instanceof NodeLinkFailure &&
        (item.code === 'STALE_AUTHORITY' || item.code === 'RESOURCE_BUSY'),
    )
  );
}

/** Read the declared checks for a gate: their receipts, or the reasons the gate must hold. */
export async function readDeterministicGateChecks(
  read: () => Promise<DeterministicChecklistCheck[] | void>,
  delaysMs: readonly number[] = DETERMINISTIC_READ_RETRY_DELAYS_MS,
): Promise<{
  checks?: DeterministicChecklistCheck[];
  reasons: RunGatePrerequisiteReason[];
}> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return { checks: (await read()) ?? undefined, reasons: [] };
    } catch (error) {
      const delayMs = delaysMs[attempt];
      if (delayMs !== undefined && isTransientReadError(error)) {
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      return { reasons: deterministicHoldReasons(error) };
    }
  }
}

function deterministicHoldReasons(error: unknown): RunGatePrerequisiteReason[] {
  // The owner validator rejects absent/stale/failed receipts. Preserve that refusal,
  // naming each owed check when it can so the worker knows which mark to rerun.
  const refused = error instanceof DeterministicGateBlockedError;
  if (refused && error.reasons.length) return error.reasons;
  return [
    {
      code: 'deterministic-not-passed',
      prerequisite: 'deterministic',
      // Any other failure never judged the receipts, so the hold names what failed instead.
      message: refused
        ? 'A declared deterministic check has no current passing receipt.'
        : `The declared deterministic checks could not be read: ${error instanceof Error ? error.message : String(error)}`,
      actionId: 'hold',
    },
  ];
}
