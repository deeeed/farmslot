import {
  type DeterministicChecklistCheck,
  NodeLinkFailure,
  type Run,
  type RunGatePrerequisiteReason,
} from '@farmslot/protocol';

import { hasSupersededSlotCleanup, readSlotRow } from '../core/state.js';
import { getRun } from '../runs/store.js';
import { DeterministicGateBlockedError } from '../tasks/worker-terminal-contract.js';

import { runSupersededSince } from './run-generation.js';
import { errorChain, isRetryableTransientStepError } from './transient-step-retry.js';

const RETRY_DELAYS_MS: readonly number[] = [250, 750, 2_000];
/**
 * No retry starts later than this after the first read began: gate refresh RPCs wait on the read,
 * and one attempt may run a slot checker for up to a minute.
 */
const RETRY_WINDOW_MS = 5_000;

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

/**
 * Whether the run still owns the checkout its checks live in, at the `generation` its gate read
 * began with. A released or reassigned slot may hold no task files, and a read that finds none
 * reports that nothing is owed.
 */
export async function runHoldsGateCheckout(run: Run, generation: number): Promise<boolean> {
  if (!run.slotId || runSupersededSince(getRun(run.id), generation)) return false;
  const row = await readSlotRow(run.slotId);
  return row?.current_run_id === run.id && (!row.cleanup_run_id || hasSupersededSlotCleanup(row));
}

/** Read the declared checks for a gate: their receipts, or the reasons the gate must hold. */
export async function readDeterministicGateChecks(
  read: () => Promise<DeterministicChecklistCheck[] | void>,
  holdsCheckout: () => Promise<boolean>,
  delaysMs = RETRY_DELAYS_MS,
  windowMs = RETRY_WINDOW_MS,
): Promise<{
  checks?: DeterministicChecklistCheck[];
  reasons: RunGatePrerequisiteReason[];
}> {
  const deadline = Date.now() + windowMs;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return { checks: (await read()) ?? undefined, reasons: [] };
    } catch (error) {
      const delayMs = delaysMs[attempt];
      if (
        delayMs !== undefined &&
        Date.now() + delayMs <= deadline &&
        isTransientReadError(error)
      ) {
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
        if (await holdsCheckout()) continue;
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
