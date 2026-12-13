// refused-completion.ts: what a run becomes when COMPLETE or FINALIZE refuses it (ADR-065
// Amendments 6, 7, 14 and 15). The run engine owns the terminal teardown it is handed here.

import {
  isStaleReceiptSendBackHold,
  pendingResultDecision,
  PipelineSteps as S,
  pipelineStepsForRun,
  type RetainedTrialEvidence,
  type Run,
  type RunStatus,
  type SlotReleaseParams,
  supersedePendingResultDecisions,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { ownsRunSlotCleanup, readSlotRow } from '../core/state.js';
import { trialSlotFreed } from '../run-completion/freed-trial.js';
import { PublishPackageRefusedError } from '../run-completion/publish-package-refused.js';
import { holdRunForResultDecision, runDeliveredResult } from '../run-completion/result-decision.js';
import {
  askForResultDecision,
  sendBackStaleReceiptOnce,
  staleReceiptSendBackDue,
} from '../run-completion/stale-receipt-send-back.js';
import type {
  TerminalTransitionCollaborators,
  TerminalTransitionRequest,
} from '../run-lifecycle/terminal-transition.js';
import { getRun, persistRunNow, updateRun, updateRunStep } from '../runs/store.js';
import { DeterministicGateBlockedError } from '../tasks/worker-terminal-contract.js';

import { runSupersededSince } from './run-generation.js';
import { isTerminalTeardownInFlight, withTerminalTeardown } from './terminal-teardown-registry.js';
import { trialEvidenceRetained, trialEvidenceStillRetained } from './trial-completion-refusal.js';

type RefusedStep = typeof S.COMPLETE | typeof S.FINALIZE;
type CompletionRefusal =
  | GatewayMethodError
  | PublishPackageRefusedError
  | DeterministicGateBlockedError;

/** The engine's terminal transition and teardown, and its view of the slot's node. */
interface RefusedCompletionPorts {
  transition(request: TerminalTransitionRequest): Promise<void>;
  /** The slot release an earlier step of this generation deferred. */
  takeRelease(runId: string, generation: number): SlotReleaseParams | undefined;
  /**
   * Ordinary failed-run teardown. Its release retains the final result once more: the worker
   * can still write between the refusal's capture and its stop.
   */
  freeSlot(release: SlotReleaseParams | undefined): TerminalTransitionCollaborators;
  /** No teardown: the worker and slot wait for recovery. */
  keepSlot(): TerminalTransitionCollaborators;
  waitForSlotNode(slotId: string): Promise<void>;
}

/**
 * Refused completion retains its workers and slot until supported recovery. A blind trial has
 * no one to recover it: once its evidence is kept it fails and frees the slot, unless the
 * engine can send a stale receipt back to its worker first.
 */
async function retain(
  ports: RefusedCompletionPorts,
  runId: string,
  generation: number,
  stepName: RefusedStep,
  error: CompletionRefusal,
): Promise<void> {
  if (runSupersededSince(getRun(runId), generation)) return;
  const evidence = await trialEvidenceRetained(runId);
  // Copying a trial's evidence takes time, so a cancel can land meanwhile.
  const current = getRun(runId);
  if (runSupersededSince(current, generation)) return;
  updateRunStep(runId, stepName, {
    status: 'failed',
    detail: error.message,
    outputs: {
      gatePrerequisiteRefusal:
        error instanceof GatewayMethodError
          ? (error.details ?? {})
          : error instanceof DeterministicGateBlockedError
            ? { readiness: { reasons: error.reasons } }
            : {},
    },
  });
  const steps = pipelineStepsForRun(current!);
  for (const next of steps.slice(steps.indexOf(stepName) + 1)) {
    updateRunStep(runId, next, { status: 'skipped' });
  }
  // A delivered result waits for a person instead of failing (ADR-065
  // Amendment 7); without one the refusal stays Amendment 6's `failed`.
  // Only a refusal the engine sends back at once holds without a card first.
  const sendBackDue = stepName === S.COMPLETE && staleReceiptSendBackDue(getRun(runId)!);
  if ((!evidence || sendBackDue) && runDeliveredResult(getRun(runId)!)) {
    let held: Run | null | undefined;
    try {
      held = await holdRunForResultDecision(
        runId,
        stepName === S.COMPLETE ? 'complete' : 'finalize',
        error.message,
        {
          patch: { metrics: { ...current!.metrics, outcome: 'partial' } },
          ...(sendBackDue ? { staleReceiptHold: evidence ? { evidence } : {} } : {}),
        },
      );
    } catch (holdError) {
      // Never left `completing`: an unrecorded hold falls back to Amendment 6.
      console.error(
        `[run-engine] run ${runId.slice(0, 8)} could not be held for a decision; failing it: ${(holdError as Error).message}`,
      );
    }
    if (held !== undefined) {
      if (held && sendBackDue) await settleStaleReceiptHold(ports, runId);
      return;
    }
  }
  await failRefusedCompletion(ports, runId, stepName, {
    error: error.message,
    outcome: error instanceof PublishPackageRefusedError ? 'failure' : 'partial',
    evidence,
    release: evidence ? ports.takeRelease(runId, generation) : undefined,
  });
}

/** Teardown that runs only when the committed failure freed the trial's slot. */
export function whenTrialFreed(
  ports: Pick<RefusedCompletionPorts, 'freeSlot' | 'keepSlot'>,
  stepName: RefusedStep,
  release: SlotReleaseParams | undefined,
): TerminalTransitionCollaborators {
  const free = ports.freeSlot(release);
  const keep = ports.keepSlot();
  const gate =
    (name: 'cleanupEvalHarness' | 'cleanupSlot' | 'cleanupWorkspace') =>
    async (run: Run): Promise<void> =>
      (trialSlotFreed(run) ? free[name] : keep[name])?.(run);
  return {
    ...free,
    cleanupEvalHarness: gate('cleanupEvalHarness'),
    cleanupSlot: async (run) =>
      trialSlotFreed(run)
        ? finishRefusedTrialCleanup(run, free.cleanupSlot)
        : keep.cleanupSlot?.(run),
    cleanupWorkspace: gate('cleanupWorkspace'),
  };
}

/**
 * Run a freed trial's owed slot teardown, at its failure or after a restart cut that short, and
 * drop the persisted obligation only once the slot is no longer the run's: a stop the release
 * could not confirm leaves the slot held for the run, and the obligation with it.
 */
export async function finishRefusedTrialCleanup(
  run: Run,
  cleanupSlot: ((run: Run) => Promise<void>) | null,
): Promise<void> {
  await cleanupSlot?.(run);
  const owed = getRun(run.id)?.engineState?.refusedTrialCleanup;
  if (!owed || ownsRunSlotCleanup(await readSlotRow(owed.slotId), run.id)) return;
  const latest = getRun(run.id)!;
  const done = updateRun(run.id, {
    engineState: { ...latest.engineState, refusedTrialCleanup: undefined },
  });
  await persistRunNow(done, 'refused trial cleanup finished');
}

/**
 * After a restart cut a freed trial's teardown short: finish it in the background, fenced like
 * any terminal teardown so later reconcile passes leave the slot alone meanwhile.
 */
export function resumeRefusedTrialCleanup(
  run: Run,
  cleanupSlot: (run: Run) => Promise<void>,
): void {
  const slotId = run.engineState?.refusedTrialCleanup?.slotId;
  if (!slotId || isTerminalTeardownInFlight(slotId)) return;
  void withTerminalTeardown(slotId, () => finishRefusedTrialCleanup(run, cleanupSlot)).catch(
    (error: unknown) =>
      // Expected while the node or worker is unreachable. The obligation stays on the run and
      // its slot stays held, so the next reconcile pass tries again.
      console.warn(
        `[run-engine] refused trial ${run.id.slice(0, 8)} cleanup not finished; retrying on the next pass: ${(error as Error).message}`,
      ),
  );
}

/**
 * Fail a refused completion. Only a trial whose kept evidence is still its current output gives
 * its slot back, decided inside the transition: a capture committed since then keeps the slot.
 */
async function failRefusedCompletion(
  ports: RefusedCompletionPorts,
  runId: string,
  stepName: RefusedStep,
  refused: {
    error: string;
    outcome: 'partial' | 'failure';
    evidence?: RetainedTrialEvidence;
    release?: SlotReleaseParams;
    settlingStatus?: RunStatus;
  },
): Promise<void> {
  const evidence = refused.evidence;
  await ports.transition({
    runId,
    kind: 'fail',
    actor: 'engine',
    ...(refused.settlingStatus ? { settlingStatus: refused.settlingStatus } : {}),
    patch: (latest) => {
      const now = new Date().toISOString();
      const patch: Partial<Run> = {
        status: 'failed',
        completedAt: now,
        error: refused.error,
        decisions: supersedePendingResultDecisions(latest.decisions, now),
        metrics: { ...latest.metrics, outcome: refused.outcome },
        // Every hold keys on `gatePrerequisiteRefusal`, so a freed trial is an ordinary failure.
        // Written with the status: a restart sees the hold or the failure, never half of each.
        // The worker stop and slot cleanup owed from here on survive a restart with it.
        ...(evidence && trialEvidenceStillRetained(latest, evidence)
          ? {
              ...(latest.slotId
                ? {
                    engineState: {
                      ...latest.engineState,
                      refusedTrialCleanup: { slotId: latest.slotId },
                    },
                  }
                : {}),
              steps: latest.steps.map((step) =>
                step.name === stepName
                  ? {
                      ...step,
                      outputs: { trialCompletionRefusal: step.outputs?.gatePrerequisiteRefusal },
                    }
                  : step,
              ),
            }
          : {}),
      };
      return patch;
    },
    // Teardown stops the worker: only once one durable write says failed. Every other write
    // records the hold or the completion until then, and a failed write leaves both in place.
    ...(evidence ? { durable: 'refused trial completion failed' } : {}),
    collaborators: evidence ? whenTrialFreed(ports, stepName, refused.release) : ports.keepSlot(),
  });
}

/**
 * Finish the engine's send-back of a stale receipt, right after the hold or after a restart cut
 * it short. A trial its worker never heard about fails, since nobody decides its hold. Feedback
 * the worker may be acting on keeps the worker and slot for a person.
 */
async function settleStaleReceiptHold(ports: RefusedCompletionPorts, runId: string): Promise<void> {
  const outcome = await sendBackStaleReceiptOnce(runId);
  const run = getRun(runId);
  if (outcome === 'sent' || !run || !isStaleReceiptSendBackHold(run)) return;
  // No pending decision: someone else is answering this hold. A capture since the hold may
  // have replaced the evidence with output that left media on the slot: a person decides then.
  const evidence = run.engineState?.staleReceiptHold?.evidence;
  if (
    outcome === 'unsent' &&
    evidence &&
    trialEvidenceStillRetained(run, evidence) &&
    pendingResultDecision(run)
  ) {
    const refused = run.steps.find((step) => step.name === S.COMPLETE);
    await failRefusedCompletion(ports, runId, S.COMPLETE, {
      error: refused?.detail ?? run.error ?? 'A completion prerequisite was refused.',
      outcome: 'partial',
      evidence,
      settlingStatus: 'needs-decision',
    });
    return;
  }
  // The run is held: a failed announcement never fails it.
  await askForResultDecision(runId).catch((error: unknown) =>
    console.warn(
      `[run-engine] run ${runId.slice(0, 8)} held, but its decision was not announced: ${(error as Error).message}`,
    ),
  );
}

/** After a restart, in the background: an absent node or slow delivery holds up no other run. */
async function resumeStaleReceiptHold(ports: RefusedCompletionPorts, run: Run): Promise<void> {
  try {
    if (run.slotId) await ports.waitForSlotNode(run.slotId);
  } catch (error) {
    // Settling without the node still ends the hold: its worker cannot be reached.
    console.warn(
      `[run-engine] node for ${run.id.slice(0, 8)} did not return before its send-back: ${(error as Error).message}`,
    );
  }
  try {
    await settleStaleReceiptHold(ports, run.id);
  } catch (error) {
    // The continuation is still on the run, so the next restart tries again.
    console.error(
      `[run-engine] stale receipt send-back for ${run.id.slice(0, 8)} not resumed: ${(error as Error).message}`,
    );
  }
}

export function createRefusedCompletion(ports: RefusedCompletionPorts) {
  return {
    /** Hold, send back or fail the run whose `stepName` was just refused. */
    retain: (runId: string, generation: number, stepName: RefusedStep, error: CompletionRefusal) =>
      retain(ports, runId, generation, stepName, error),
    /** Finish a send-back a restart interrupted. Reports its own failures. */
    resumeStaleReceiptHold: (run: Run) => resumeStaleReceiptHold(ports, run),
  };
}
