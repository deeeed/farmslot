// Shared types and gate-state guards for run decision resolution & continuation.
import {
  type AssessmentRecord,
  type EvidenceAttestationApprover,
  isGateParkInFlightOrFreed,
  isSlotFreedByPark,
  MachineParkEligibilityCodes,
  type Run,
  type RunCancelParams,
  type RunDecision,
  type RunResolveDecisionResult,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../../core/method-error.js';
import type { admittedFailureSnapshot } from '../../intelligence/triage/snapshot.js';
import type { MachineParkGateRestoreResult } from '../../machine-parking/service.js';
import {
  isHumanGateReviewRequestAction,
  isResumeCarriedHumanGateAction,
} from '../../run-engine/decision-replay.js';
import { hasEngineDecisionWaiter } from '../../run-engine/engine-decisions.js';
import { isGateDecision } from '../../run-engine/gate-policy.js';
import type { assertReviewLaunchStateForSlot } from '../../run-engine/review-launch-gate.js';
import type { admitVisualRepair } from '../../run-engine/visual-repair.js';
import { getRun } from '../../runs/store.js';

import type { runReplayStep } from './replay-step.js';

export const ACCEPTING_FINDINGS = 'Accepting review findings';

export type TriageAssessmentPrice = NonNullable<
  NonNullable<AssessmentRecord['reservation']>['price']
>;

export type GateParkRestoreAttemptResult =
  | { kind: 'none' }
  | {
      kind: 'restored';
      gateParkRestore: NonNullable<RunResolveDecisionResult['gateParkRestore']>;
    }
  | {
      kind: 'queued';
      run: Run;
      queueItemId: string;
    };

export interface RunResolveDecisionDependencies {
  replayStep?: typeof runReplayStep;
  assertGatePrerequisites?: import('../../run-engine/gate-prerequisites.js').GatePrerequisiteAssertion;
  probePublicationBase?: typeof import('../../run-engine/branch-freshness.js').probeRunBaseFreshness;
  /** Supplied only by the authenticated ingress, never RPC parameters or background callers. */
  authorizeEvidenceAttestation?: (action?: string) => EvidenceAttestationApprover;
  /**
   * Gateway-owned attestation authorization receipt verified live during the
   * authenticated RPC call before enqueueing a deferred restore (ADR-075 Phase 2).
   * Supplied only by internal deferred-restore replay, never external RPC params.
   */
  deferredAttestationReceipt?: import('@farmslot/protocol').QueueVerifiedAttestationReceipt;
  triageSnapshot?: (
    runId: string,
    step: string,
    price: TriageAssessmentPrice,
  ) => Promise<
    Pick<Awaited<ReturnType<typeof admittedFailureSnapshot>>, 'snapshotHash' | 'sources'>
  >;
  resumeRun?: (runId: string) => Promise<void>;
  isRunEngineDriven?: (runId: string) => boolean;
  cancelRun?: (params: RunCancelParams) => Promise<unknown>;
  assertReviewLaunchAllowed?: typeof assertReviewLaunchStateForSlot;
  /**
   * ADR-054 `free-slot`: brings a run whose park freed its slot back before its
   * gate is answered.
   */
  restoreGatePark?: (runId: string) => Promise<MachineParkGateRestoreResult>;
  /** ADR-075: injectable deferred-restore queue hook for busy-slot restores. */
  enqueueDeferredRestore?: (
    params: import('../../backlog/dispatch-queue.js').EnqueueRestoreParams,
  ) => { id: string } | Promise<{ id: string }>;
  /** Send back admission; injectable so refusal-before-consumption can be proved. */
  admitVisualRepair?: typeof admitVisualRepair;
}

/**
 * With more than one open gate decision, only the one an engine waits on takes a gate
 * action (the newest when no engine waits). An action on another would report ok and
 * then be dropped, so it is refused with the decision to act on instead.
 */
export function assertCurrentGateDecision(run: Run, decision: RunDecision): void {
  if (!isGateDecision(decision)) return;
  const open = run.decisions.filter((d) => isGateDecision(d) && !d.resolvedAt);
  if (open.length <= 1) return;
  const current =
    [...open].reverse().find((d) => hasEngineDecisionWaiter(d.id)) ?? open[open.length - 1];
  if (current && current.id !== decision.id)
    throw new GatewayMethodError(
      'RUN_GATE_NOT_READY',
      `Gate decision ${decision.id} has been replaced by ${current.id}; act on the current gate.`,
    );
}

/**
 * Guards the write in runResolveDecision after its awaits: whoever resolved
 * the decision during that window wins. Reads the store fresh rather than trusting
 * the caller's reference. Exported for tests.
 */
export function assertDecisionStillUnresolved(runId: string, decisionId: string): void {
  const run = getRun(runId);
  const fresh = run?.decisions.find((d) => d.id === decisionId);
  if (!fresh || fresh.resolvedAt) throw new Error(`Decision already resolved`);
  assertCurrentGateDecision(run!, fresh);
}

/**
 * Why the resume that carries a gate action no engine waits for (after a gateway restart, the
 * re-presented gate has none) would not apply it, or undefined.
 */
export function unwaitedGateActionBlocker(
  run: Run,
  decision: RunDecision,
  actionId: string,
): string | undefined {
  if (decision.type === 'engine_human_gate' && !isResumeCarriedHumanGateAction(actionId))
    return `a resumed gate does not apply ${actionId}`;
  const reviewRequest =
    run.status === 'reconciling' &&
    isHumanGateReviewRequestAction(actionId) &&
    typeof decision.context?.reviewRequestConsumedAt !== 'string';
  if (!reviewRequest && !['blocked', 'human-gating'].includes(run.status))
    return `the run is ${run.status}, not waiting at its gate`;
  const other = run.decisions.find(
    (d) =>
      d.id !== decision.id &&
      !d.resolvedAt &&
      !(isGateDecision(d) && !hasEngineDecisionWaiter(d.id)),
  );
  return other ? `the run also waits on its ${other.type} decision ${other.id}` : undefined;
}

/**
 * ADR-054 `free-slot`: nothing may consume a decision while a park is in flight.
 */
export function assertNotGateParked(runId: string, run: Run): void {
  if (!isGateParkInFlightOrFreed(run)) return;
  const code = isSlotFreedByPark(run)
    ? MachineParkEligibilityCodes.freedSlotRestoreRequired
    : MachineParkEligibilityCodes.gateParkInFlight;
  throw new GatewayMethodError(
    code,
    `Run ${runId} is gate-parked; its decisions cannot be resolved until it is restored`,
    { userAction: 'Restore the run into a slot before answering its gate, or cancel the run.' },
  );
}
