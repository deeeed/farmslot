import {
  type DeterministicChecklistCheck,
  type HumanPublicationAdoptionReceipt,
  NodeLinkFailure,
  type Run,
  type RunGatePrerequisiteReason,
} from '@farmslot/protocol';

import { loadSlotVars, SlotConfigError } from '../core/config.js';
import { GatewayMethodError } from '../core/method-error.js';
import { readSlotRow, SLOT_PHASE_RELEASING } from '../core/state.js';
import { getRun } from '../runs/store.js';
import { isNoCodeTerminalDisposition } from '../tasks/worker-signals.js';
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
 * The checkout the run's checks live in, or null when the run does not hold it at `generation`.
 * A released, reassigned or reconfigured slot may hold no task files, and a read that finds none
 * reports that nothing is owed, so a read repeats only from the checkout it began with.
 */
export async function heldGateCheckout(run: Run, generation: number): Promise<string | null> {
  if (!run.slotId || runSupersededSince(getRun(run.id), generation)) return null;
  const row = await readSlotRow(run.slotId);
  if (
    row?.current_run_id !== run.id ||
    row.cleanup_run_id === run.id ||
    row.cleanup_release_token ||
    row.phase === SLOT_PHASE_RELEASING
  )
    return null;
  try {
    const { machine, remoteRepo } = await loadSlotVars(run.slotId);
    return `${machine}:${remoteRepo}`;
  } catch (error) {
    // A slot dropped from the pool has no checkout; the check read itself reports why.
    if (error instanceof SlotConfigError && error.code === 'SLOT_NOT_FOUND') return null;
    throw error;
  }
}

/** Read the declared checks for a gate: their receipts, or the reasons the gate must hold. */
export async function readDeterministicGateChecks(
  ...params: Parameters<typeof readWithRetry>
): Promise<{
  checks?: DeterministicChecklistCheck[];
  reasons: RunGatePrerequisiteReason[];
}> {
  try {
    return { checks: (await readWithRetry(...params)) ?? undefined, reasons: [] };
  } catch (error) {
    return { reasons: deterministicHoldReasons(error) };
  }
}

/**
 * Whether a person's adoption of a merged PR settles the declared checks: the change already
 * landed, so a stale or missing local receipt can no longer hold it back. An unmerged PR, an
 * unattested content match and a service adoption still owe their receipts.
 */
export function skipsDeterministicChecksForAdoptedMergedPr(
  adoption: HumanPublicationAdoptionReceipt | undefined,
): boolean {
  if (adoption?.observedState !== 'merged' || adoption.approver.subjectKind === 'service')
    return false;
  // Receipts without `attested` record it as the match type; those without a match were attested.
  return adoption.attested === true || (adoption.match?.type ?? 'attested') === 'attested';
}

/**
 * The gate's declared checks, unless its phase and recorded adoption leave none owed. A no-change
 * run is still read: its missing `ci.local_check` row is what excuses its acceptance ledger.
 */
export async function readGateDeterministicChecks(
  run: Run,
  phase: 'publication' | 'post-publication',
  read: () => Promise<DeterministicChecklistCheck[] | void>,
  heldCheckout: () => Promise<string | null>,
): ReturnType<typeof readDeterministicGateChecks> {
  if (
    phase === 'post-publication' &&
    !isNoCodeTerminalDisposition(run.metrics.disposition) &&
    skipsDeterministicChecksForAdoptedMergedPr(
      run.engineState?.publishGate?.humanPublicationAdoption,
    )
  )
    return { checks: undefined, reasons: [] };
  return readDeterministicGateChecks(read, heldCheckout);
}

/** The ordinary gate at finalize, less the declared checks the run's adoption settles. */
export async function assertFinalizeGateReady(
  run: Run,
  assertReady: (run: Run, prepared: null, action: 'finalize') => Promise<unknown>,
): Promise<void> {
  try {
    await assertReady(run, null, 'finalize');
  } catch (error) {
    // Safe to pass only when settled checks are all it refused on; anything else still refuses.
    const reasons =
      error instanceof GatewayMethodError && error.code === 'RUN_GATE_NOT_READY'
        ? (error.details as { reasons?: RunGatePrerequisiteReason[] } | undefined)?.reasons
        : undefined;
    if (
      !reasons?.length ||
      reasons.some((reason) => reason.prerequisite !== 'deterministic') ||
      !skipsDeterministicChecksForAdoptedMergedPr(
        run.engineState?.publishGate?.humanPublicationAdoption,
      )
    )
      throw error;
  }
}

async function readWithRetry(
  read: () => Promise<DeterministicChecklistCheck[] | void>,
  heldCheckout: () => Promise<string | null>,
  delaysMs = RETRY_DELAYS_MS,
  windowMs = RETRY_WINDOW_MS,
): Promise<DeterministicChecklistCheck[] | void> {
  const checkout = await heldCheckout();
  const deadline = Date.now() + windowMs;
  let refusal: unknown;
  for (let attempt = 0; ; attempt += 1) {
    try {
      const checks = await read();
      // The checkout can move while the repeat reads it; its answer then judges another one.
      if (attempt === 0 || (await heldCheckout()) === checkout) return checks;
    } catch (error) {
      const delayMs = delaysMs[attempt];
      if (checkout === null || delayMs === undefined || !isTransientReadError(error)) throw error;
      refusal = error;
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      if ((await heldCheckout()) === checkout && Date.now() <= deadline) continue;
    }
    throw refusal;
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
