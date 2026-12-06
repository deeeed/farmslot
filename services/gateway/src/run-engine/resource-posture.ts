/**
 * The only place that maps run-engine lifecycle boundaries to ADR-054 postures.
 *
 * Call sites name the *boundary they reached* — a durable operator wait, a
 * resolved gate, validation preparation, a cancel, a family terminal. They never
 * name a posture, a step, a runner, or a project. That keeps flows with
 * different step orders (MONITOR hold, HUMAN_GATE, CI watch) behaving the same.
 */
import {
  isGateParkInFlightOrFreed,
  isResourcePostureGateChoice,
  type ResourcePosture,
  type ResourcePostureGateChoice,
  type RuntimeCapabilityAcquireConflict,
  type RuntimeCapabilityProofRequirement,
  type RuntimePostureApplyResult,
} from '@farmslot/protocol';

import { getRun, updateRun } from '../runs/store.js';
import {
  CONSTRAINED_MACHINE_MAX_ACTIVE_SLOTS,
  type EffectiveWaitPolicyInput,
  type EffectiveWaitPolicyResolution,
  isHostPressureElevated,
  resolveEffectiveWaitPolicy,
  type ResourcePostureRequest,
  type RunResourcePostureReconciler,
  shouldRetainWarmInfraForSameProject,
  type WarmInfraAffinityInput,
} from '../runtime-capabilities/posture.js';
import { getRunResourcePostureReconciler } from '../runtime-capabilities/posture-runtime.js';

export {
  CONSTRAINED_MACHINE_MAX_ACTIVE_SLOTS,
  type EffectiveWaitPolicyInput,
  type EffectiveWaitPolicyResolution,
  isHostPressureElevated,
  resolveEffectiveWaitPolicy,
  shouldRetainWarmInfraForSameProject,
  type WarmInfraAffinityInput,
};

export const RUN_POSTURE_BOUNDARIES = [
  /** The run parked itself on an operator or on CI and will not progress alone. */
  'operator-wait',
  /** An operator just resolved a gate; their choice governs the wait that follows. */
  'gate-resolved',
  /** A validation action or recipe rerun is about to run and needs its proof plan. */
  'validation-prepare',
  /** The run was cancelled. */
  'cancel',
  /** The run family is finished with the slot. */
  'family-terminal',
] as const;

export type RunPostureBoundary = (typeof RUN_POSTURE_BOUNDARIES)[number];

const BOUNDARY_POSTURE: Record<RunPostureBoundary, ResourcePosture> = {
  'operator-wait': 'operator-wait',
  // A resolved gate is still a wait until the choice says otherwise; the choice
  // is what can promote it to `active` or `parked`.
  'gate-resolved': 'operator-wait',
  'validation-prepare': 'active',
  cancel: 'terminal',
  'family-terminal': 'terminal',
};

export function postureForBoundary(boundary: RunPostureBoundary): ResourcePosture {
  return BOUNDARY_POSTURE[boundary];
}

/** Reads the typed gate choice a client sent with `run.resolveDecision`. */
export function gateChoiceFromSelectionData(
  selectionData: Record<string, unknown> | undefined,
): ResourcePostureGateChoice | undefined {
  const value = selectionData?.resourcePosture;
  return isResourcePostureGateChoice(value) ? value : undefined;
}

export interface ReconcileRunPostureRequest {
  runId: string;
  boundary: RunPostureBoundary;
  gateChoice?: ResourcePostureGateChoice;
  /** Overrides the registry's stored proof plan (validation re-applies its own). */
  proofRequirements?: RuntimeCapabilityProofRequirement[];
  operationId?: string;
  assertAdmissible?: ResourcePostureRequest['assertAdmissible'];
}

function isWaitBoundary(boundary: RunPostureBoundary): boolean {
  return boundary === 'operator-wait' || boundary === 'gate-resolved';
}

/**
 * Reconcile one boundary. Never throws: a lifecycle boundary must not lose the
 * operator hold, the cancel, or the slot teardown it is attached to because a
 * provider or the project catalog was unreachable. The failure is not
 * discarded — it is persisted on the run as a posture transition failure that
 * clients render, and logged here.
 */
export async function reconcileRunPosture(
  request: ReconcileRunPostureRequest,
  reconciler: RunResourcePostureReconciler = getRunResourcePostureReconciler(),
): Promise<RunPostureReconcileOutcome> {
  const posture = postureForBoundary(request.boundary);
  const run = getRun(request.runId);
  // ADR-054: a park record that is still in flight owns this run's resources.
  // Engine boundaries do not pass the public RPC's admission check, so without
  // this a boundary reached mid-park would act on a slot the park is releasing.
  if (run && isWaitBoundary(request.boundary) && isGateParkInFlightOrFreed(run)) {
    console.log(
      `[run-engine] posture reconcile for ${request.runId.slice(0, 8)} at boundary ` +
        `'${request.boundary}' skipped: a gate park is in flight`,
    );
    return { ok: false, error: GATE_PARK_IN_FLIGHT_BOUNDARY_SKIP };
  }
  // The operator's choice for the wait they just ended also governs the wait
  // that follows it (a gate resolving into a CI watch is one operator decision).
  // A restore that re-presented the gate suppresses that inheritance ONCE, so a
  // stored `free-slot` cannot re-park the run before the operator sees it.
  //
  // Resolved INSIDE the reconciler's per-run queue, not here: reading the run
  // and clearing the suppression is a read-modify-write on `resourcePosture`,
  // and the reconciler is the only thing that serializes writes to it. Deciding
  // out here would race a concurrent boundary and could drop the other's write.
  try {
    const result = await reconciler.apply({
      runId: request.runId,
      posture,
      ...(request.gateChoice ? { gateChoice: request.gateChoice } : {}),
      // Passed at EVERY wait boundary, including one that already carries an
      // explicit choice. The hook consumes the one-shot suppression, and an
      // explicit choice wins over what it returns — so answering the restored
      // gate explicitly clears the suppression too. Passing it only when no
      // choice was given left the suppression armed at that generation, and the
      // next inheriting wait swallowed a fresh choice once.
      ...(isWaitBoundary(request.boundary)
        ? { resolveInheritedGateChoice: consumeInheritedGateChoice }
        : {}),
      ...(request.proofRequirements ? { proofRequirements: request.proofRequirements } : {}),
      ...(request.operationId ? { operationId: request.operationId } : {}),
      ...(request.assertAdmissible ? { assertAdmissible: request.assertAdmissible } : {}),
    });
    return { ok: result.ok, result };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(
      `[run-engine] posture reconcile for ${request.runId.slice(0, 8)} at boundary ` +
        `'${request.boundary}' failed: ${detail}`,
    );
    // Not swallowed: the failure becomes a durable `failed` transition on the
    // run so posture status and reconnecting clients see it. The boundary itself
    // must still complete — losing an operator hold, a cancel, or a slot
    // teardown because a provider was unreachable would be the worse outcome.
    let recordFailureError: string | undefined;
    try {
      await reconciler.recordFailure(request.runId, posture, detail, request.operationId);
    } catch (recordError) {
      // A secondary failure of the recorder itself is NOT discarded: it is named,
      // logged with both reasons, and returned to the caller so the boundary can
      // surface it. Rethrowing here is what would be wrong — this catch exists
      // only because the alternative is dropping the operator hold, the cancel,
      // or the slot teardown this reconcile is attached to. Callers that can
      // safely fail (the RPC path) go through `apply`, which never routes here.
      recordFailureError = recordError instanceof Error ? recordError.message : String(recordError);
      console.error(
        `[run-engine] posture failure for ${request.runId.slice(0, 8)} could not be persisted: ` +
          `reconcile failed with "${detail}" and recording that failed with ` +
          `"${recordFailureError}"`,
      );
    }
    return {
      ok: false,
      error: detail,
      ...(recordFailureError ? { recordFailureError } : {}),
    };
  }
}

/**
 * Why a wait boundary declined to act. Surfaced as an ordinary `unavailable`
 * outcome so every existing caller handles it without a new branch.
 */
export const GATE_PARK_IN_FLIGHT_BOUNDARY_SKIP =
  'a gate park is in flight for this run; its posture is owned by the park record';

/**
 * The gate choice a wait boundary inherits, resolved and consumed inside the
 * reconciler's per-run queue.
 *
 * Returns nothing when a restore suppressed the inheritance for the generation
 * the run is still on — the restored gate then falls back to the framework
 * default, so it cannot re-park the run before the operator has seen it. The
 * suppression is cleared here whether or not it applied: a stale one belonging
 * to a generation the run has left must not linger.
 */
export function consumeInheritedGateChoice(runId: string): ResourcePostureGateChoice | undefined {
  const run = getRun(runId);
  const posture = run?.resourcePosture;
  if (!posture) return undefined;
  const suppressedFor = posture.gateChoiceSuppressedForGeneration;
  if (suppressedFor === undefined) return posture.gateChoice;
  const { gateChoiceSuppressedForGeneration: _consumed, ...rest } = posture;
  updateRun(runId, { resourcePosture: rest });
  // Only the generation it was set for is suppressed; a run that has moved on
  // inherits normally, because that suppression was for a gate now gone.
  // `?? 0` matches how every other generation comparison in the engine defaults
  // a missing engineState, so the two cannot disagree about the same run.
  return suppressedFor === (run?.engineState?.generation ?? 0) ? undefined : posture.gateChoice;
}

export type RunPostureReconcileOutcome =
  | { ok: boolean; result: RuntimePostureApplyResult; error?: undefined }
  | {
      ok: false;
      result?: undefined;
      error: string;
      /** Set when the failure could not even be written to the run's posture. */
      recordFailureError?: string;
    };

export type GateChoiceOutcome =
  | { kind: 'applied' }
  | { kind: 'rejected'; code?: string; reason: string }
  | { kind: 'unavailable'; reason: string };

/**
 * What a resolved gate choice actually did. Pure so the gate's branch is
 * testable without standing up a whole publication gate.
 *
 * A rejection is already durable on the run (the reconciler rolled the posture
 * back and recorded a `rejected` transition), so the caller must NOT reconcile
 * again to "restore" anything: a second apply would overwrite that transition
 * with an `applied` one and erase the only record the operator has.
 */
export function resolveGateChoiceOutcome(outcome: RunPostureReconcileOutcome): GateChoiceOutcome {
  if (outcome.error !== undefined) {
    return {
      kind: 'unavailable',
      reason: outcome.recordFailureError
        ? `${outcome.error} (and the failure could not be persisted: ${outcome.recordFailureError})`
        : outcome.error,
    };
  }
  const rejection = outcome.result.transition.rejection;
  if (!rejection) return { kind: 'applied' };
  return {
    kind: 'rejected',
    ...('code' in rejection && rejection.code ? { code: rejection.code } : {}),
    reason: rejection.reason,
  };
}

/**
 * What preparation decided.
 *
 * `waiting` is the third answer, distinct from success and from failure: the
 * run is queued behind a scoped claim and the Gateway will re-drive this
 * preparation itself when the claim is reserved for it. A caller must not treat
 * it as an error — there is nothing for an operator to fix — and must not treat
 * it as success either, because no provider is up yet.
 */
export type PrepareRunPostureOutcome =
  | { ok: true; conflict?: undefined }
  | {
      ok: false;
      waiting?: false;
      reason: string;
      /**
       * The acquire conflict behind the refusal, when there was one.
       *
       * Carried so a caller can tell a refusal about the HOST from a refusal
       * about the run. Host pressure clears by itself and a reserved claim is
       * worth keeping in line for; anything else has to give the claim back.
       */
      conflict?: RuntimeCapabilityAcquireConflict;
    }
  | {
      ok: false;
      waiting: true;
      reason: string;
      conflict?: RuntimeCapabilityAcquireConflict;
    };

/**
 * Validation preparation is `active` with the action's proof plan re-applied.
 * Returns the blocking reason when a required capability cannot be acquired, so
 * the caller can refuse the action before it touches the slot.
 */
export async function prepareRunPostureForValidation(
  runId: string,
  proofRequirements?: RuntimeCapabilityProofRequirement[],
  reconciler?: RunResourcePostureReconciler,
  options: Pick<ReconcileRunPostureRequest, 'assertAdmissible'> = {},
): Promise<PrepareRunPostureOutcome> {
  const outcome = await reconcileRunPosture(
    {
      runId,
      boundary: 'validation-prepare',
      ...options,
      ...(proofRequirements ? { proofRequirements } : {}),
    },
    reconciler,
  );
  if (outcome.error !== undefined) return { ok: false, reason: outcome.error };
  const rejection = outcome.result.transition.rejection;
  if (rejection) {
    // A scoped wait is not a refusal. The run holds a durable place in a claim
    // queue, and when the holder releases, the drain reserves the claim and the
    // Gateway re-drives this same preparation. Reporting it as a failure sent
    // callers down an error path for a run that is simply next in line, and a
    // rerun that threw here could never be resumed.
    const wait =
      rejection.kind === 'capability-unavailable' && rejection.conflict.kind === 'scoped-wait'
        ? rejection.conflict
        : undefined;
    // A refusal about the HOST, while this run already holds a place in line, is
    // also a wait rather than a failure. Host pressure clears on its own and the
    // run keeps whatever it has earned — a queue place, or a reservation the
    // drain already granted it. Reporting it as a plain failure made the rerun's
    // poll throw, and the throw handler then gave up the very reservation the
    // run had just won: pressure alone could lose a device the run already held.
    const held = outcome.result.status.resourceWait;
    if (
      !wait &&
      held &&
      rejection.kind === 'capability-unavailable' &&
      rejection.conflict.kind === 'host-pressure'
    ) {
      return {
        ok: false,
        waiting: true,
        reason:
          `runtime capability '${held.capabilityId}' is ${held.phase} on '${held.claimId}' at ` +
          `${held.scope} scope while host pressure refused '${rejection.capabilityId}': ${rejection.conflict.reason}`,
        conflict: rejection.conflict,
      };
    }
    if (wait) {
      return {
        ok: false,
        waiting: true,
        reason:
          `runtime capability '${wait.capabilityId}' is queued behind '${wait.claimId}' at ` +
          `${wait.scope} scope, held by ${wait.owner.runId}; this run is position ${wait.position}`,
        conflict: wait,
      };
    }
    return {
      ok: false,
      reason:
        rejection.kind === 'capability-unavailable'
          ? `runtime capability '${rejection.capabilityId}' is unavailable: ${rejection.reason}`
          : rejection.reason,
      ...(rejection.kind === 'capability-unavailable' ? { conflict: rejection.conflict } : {}),
    };
  }
  const failures = outcome.result.transition.failures;
  if (failures.length > 0) {
    return {
      ok: false,
      reason: failures.map((failure) => `${failure.capabilityId}: ${failure.reason}`).join('; '),
    };
  }
  return { ok: true };
}
