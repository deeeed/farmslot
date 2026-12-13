// stale-receipt-send-back.ts: ADR-065 Amendment 14. A completion refused only for stale CI
// receipts goes back to its worker once, by the engine, before anyone is asked to decide.

import {
  pendingResultDecision,
  type Run,
  type RunDecision,
  type RunGatePrerequisiteReason,
} from '@farmslot/protocol';

import { getRun, persistRunNow, updateRun } from '../runs/store.js';
import { runWithSystemOriginator } from '../security/work-originator.js';

import {
  completionFeedback,
  decisionReason,
  publishDecision,
  refusal,
  resolveResultDecision,
  sendBack,
} from './result-decision.js';

/**
 * - `sent`: the worker has it, or may have it, and the run monitors its next signal.
 * - `unsent`: nothing reached the worker.
 * - `uncertain`: the worker has it, or may have it, and monitoring did not resume.
 */
export type StaleReceiptSendBackOutcome = 'sent' | 'unsent' | 'uncertain';

/** Every refused prerequisite is a stale CI receipt. */
function onlyStaleReceipts(reasons: readonly RunGatePrerequisiteReason[] | undefined): boolean {
  return (
    Boolean(reasons?.length) && reasons!.every((reason) => reason.code === 'deterministic-stale')
  );
}

/** A COMPLETE refusal whose every owed check is a stale CI receipt. */
function staleReceiptRefusal(decision: RunDecision): boolean {
  const payload = decision.payload;
  return (
    payload?.kind === 'result-decision' &&
    payload.stoppedAt === 'complete' &&
    onlyStaleReceipts(payload.refusal?.reasons)
  );
}

/** COMPLETE's recorded refusal will be sent back at once: its hold needs no card. */
export function staleReceiptSendBackDue(run: Run): boolean {
  return (
    !run.engineState?.staleReceiptSendBack && onlyStaleReceipts(refusal(run, 'complete')?.reasons)
  );
}

/** Deliver a send-back the run already recorded: its saved instruction is never sent twice. */
async function continueSendBack(run: Run, decisionId: string): Promise<void> {
  const refused = refusal(run, 'complete');
  const reason = decisionReason(run, 'complete', undefined, refused);
  await sendBack(
    run,
    'complete',
    reason,
    decisionId,
    completionFeedback({ reason, refusal: refused }),
    { automatic: true },
  );
}

/**
 * A stale CI receipt is the worker's to rerun: a held run sends it back once with the
 * steps to mark again, and any later stale refusal waits for a person.
 * The marker lives in engineState because a completion replay drops resolved decisions.
 * Called again after a restart, it finishes the send-back from wherever it stopped.
 */
export async function sendBackStaleReceiptOnce(
  runId: string,
): Promise<StaleReceiptSendBackOutcome> {
  const { CompletionFeedbackDeliveryError, completionFeedbackMayBeOutstanding } =
    await import('./completion-send-back.js');
  const run = getRun(runId);
  const decision = pendingResultDecision(run);
  const recorded = run?.engineState?.staleReceiptSendBack;
  try {
    if (decision && !recorded && staleReceiptRefusal(decision)) {
      // The engine decides this, not the person whose session started the run.
      await runWithSystemOriginator(() =>
        resolveResultDecision(
          { runId, decisionId: decision.id, actionId: 'send-back' },
          { staleReceiptSendBack: true },
        ),
      );
      return 'sent';
    }
    if (run && !decision && recorded) {
      await runWithSystemOriginator(() => continueSendBack(run, recorded.decisionId));
      return 'sent';
    }
  } catch (error) {
    console.warn(
      `[result-decision] automatic send-back for ${runId.slice(0, 8)} did not complete: ${(error as Error).message}`,
    );
    // Handed over without a confirmation: monitoring resumed before this was thrown.
    if (error instanceof CompletionFeedbackDeliveryError && error.handedOver) return 'sent';
  }
  // The delivery record is written before the first key and cleared when none was typed.
  const latest = getRun(runId);
  return latest && completionFeedbackMayBeOutstanding(latest) ? 'uncertain' : 'unsent';
}

/** The engine's send-back ended without the worker: the hold is now a person's to decide. */
export async function askForResultDecision(runId: string): Promise<void> {
  const run = getRun(runId);
  const decision = pendingResultDecision(run);
  if (!run || !decision) return;
  const asked = updateRun(runId, {
    engineState: { ...run.engineState, staleReceiptHold: undefined },
  });
  // Written first: the card is a person's only once disk agrees it is no longer the engine's.
  await persistRunNow(asked, 'stale receipt send-back left to a person');
  await publishDecision(asked, decision);
}
