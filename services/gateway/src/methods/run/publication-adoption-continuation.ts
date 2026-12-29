// The hold a restart leaves behind a published-PR adoption, and the retry that continues past it.
import {
  type HumanPublicationAdoptionReceipt,
  isHeldForResultDecision,
  isStaleReceiptSendBackHold,
  pendingResultDecision,
  type PublicationAdopter,
  refusedCompletionStep,
  type ResultDecision,
  type Run,
  type RunAdoptPublishedPrResult,
} from '@farmslot/protocol';

import { skipsDeterministicChecksForAdoptedMergedPr } from '../../run-engine/deterministic-gate-read.js';
import { getRun } from '../../runs/store.js';
import { isNoCodeTerminalDisposition } from '../../tasks/worker-signals.js';

import { adoptionIdentity } from './publication-adoption-checks.js';

/**
 * Whether any result was held when the publication was adopted. A recapture or restart presents a
 * hold again with another output, so its own content cannot say how old it is.
 */
function resultHeldAt(run: Run, adoptedAt: string): boolean {
  return run.decisions.some(
    ({ payload, createdAt, resolvedAt }) =>
      payload?.kind === 'result-decision' &&
      createdAt <= adoptedAt &&
      (!resolvedAt || resolvedAt >= adoptedAt),
  );
}

/**
 * The hold a refused COMPLETE or FINALIZE raised while it continued this adoption, as when a gateway
 * restart cut in right after the receipt was saved (run 2a2127e0). A person already attested that the
 * merged PR is this run's publication, so a retry reads the live checks again instead of waiting on
 * that hold. A person still decides a hold that was there before the adoption, one from a later
 * generation, and one refused on anything but a declared check or the run's own state.
 */
export function continuationHold(
  run: Run,
  adoption: HumanPublicationAdoptionReceipt,
  adopter: PublicationAdopter,
): ResultDecision | undefined {
  const held =
    isHeldForResultDecision(run) && !isStaleReceiptSendBackHold(run)
      ? pendingResultDecision(run)
      : undefined;
  if (
    !held ||
    refusedCompletionStep(run)?.name !== held.payload.stoppedAt ||
    adopter.subjectKind === 'service' ||
    !skipsDeterministicChecksForAdoptedMergedPr(adoption) ||
    isNoCodeTerminalDisposition(run.metrics.disposition) ||
    (run.engineState?.generation ?? 0) !== adoption.generation ||
    resultHeldAt(run, adoption.adoptedAt)
  )
    return undefined;
  const reasons = held.payload.refusal?.reasons ?? [];
  return reasons.length > 0 &&
    reasons.every(({ prerequisite }) => ['deterministic', 'lifecycle'].includes(prerequisite))
    ? held
    : undefined;
}

export interface SupersededHold {
  hold: ResultDecision;
  /** The run the live checks passed for. */
  identity: string;
}

/** Run the refused step again, which checks its own gate; the replay supersedes the hold. */
export async function continuePastHold(
  { hold, identity }: SupersededHold,
  result: RunAdoptPublishedPrResult,
  sameApprover: () => boolean,
  emit: (event: string, payload: unknown) => void,
): Promise<RunAdoptPublishedPrResult> {
  const { runId, generation } = result.receipt;
  const { continuePRCompletionStep } = await import('./replay-step.js');
  const { run, continued } = await continuePRCompletionStep(
    runId,
    hold.payload.stoppedAt === 'complete' ? 'complete' : 'finalize',
    emit,
    async () => {
      const latest = getRun(runId);
      return latest !== undefined && adoptionIdentity(latest) === identity && sameApprover();
    },
  );
  // An identical concurrent adoption may have replayed it first, which starts a new generation.
  const resumed = continued || (run.engineState?.generation ?? 0) > generation;
  return { ...result, run, continuation: resumed ? 'resumed' : 'waiting' };
}
