import type {
  PressureAdmissionDecision,
  PressureAdmissionReference,
  PressureAdmissionRejected,
  PressureOverrideAudit,
} from '@farmslot/protocol';

export interface ExecutePressureOutcome {
  rejection: PressureAdmissionRejected | null;
  acceptedOverride: PressureOverrideAudit | null;
}

function unavailablePressureRejection(machine: string): PressureAdmissionRejected {
  return {
    outcome: 'rejected',
    machine,
    state: 'unavailable',
    code: 'PRESSURE_EVIDENCE_UNAVAILABLE',
    reason: `No pressure admission decision was produced for machine ${machine}; dispatch fails closed.`,
    causes: [],
    evidence: {
      machine,
      generation: null,
      evaluatedAt: new Date().toISOString(),
      samples: [],
      consecutiveCriticalSamples: 0,
      requiredConsecutiveCriticalSamples: 0,
      staleAfterMs: 0,
      latestSampleAt: null,
    },
    overridable: false,
  };
}

function resolveAdmittedPressureRejection(
  machine: string,
  decision: Extract<PressureAdmissionDecision, { outcome: 'admitted' }>,
  storedOverride: PressureOverrideAudit | undefined,
  admissionRef: PressureAdmissionReference | undefined,
  attemptKey: string | undefined,
): PressureAdmissionRejected | null {
  // Kill switch off: deliberate global bypass ignores misdirected/consumed overrides
  // and preview identity refs recorded while admission was enabled.
  if (decision.state === 'disabled') return null;
  // Guard enabled: an override bound to a DIFFERENT machine rejects even when
  // the selected machine's own decision is green. A misdirected override is
  // operator intent that must not silently evaporate.
  if (storedOverride && storedOverride.machine !== machine) {
    return {
      outcome: 'rejected',
      machine,
      state: 'stale',
      code: 'PRESSURE_OVERRIDE_MISMATCH',
      reason: `Override is bound to machine ${storedOverride.machine} but the dispatch targets ${machine}; drop the override or submit one for this machine.`,
      causes: [],
      evidence: decision.evidence,
      overridable: false,
    };
  }
  // One-shot consumption: while the pressure guard is enabled, an override
  // spent by another DISPATCH attempt can never admit again, even if pressure
  // has receded or the generation happens to still match. Keep this before the
  // decision-state branch so replay cannot become green and silently bypass
  // the authorization record.
  if (storedOverride?.consumed && storedOverride.consumed.attemptKey !== attemptKey) {
    return {
      outcome: 'rejected',
      machine,
      state: 'sustained-critical',
      code: 'PRESSURE_OVERRIDE_CONSUMED',
      reason: `Override for ${machine} was already consumed at ${storedOverride.consumed.consumedAt} by dispatch attempt ${storedOverride.consumed.attemptKey}; submit a fresh override for this dispatch.`,
      causes: [],
      evidence: decision.evidence,
      overridable: true,
    };
  }
  // FIND_SLOT validated and consumed the ref before claiming the slot; a long
  // PREPARE afterwards must not fail green-to-green here. Only an UNconsumed
  // ref (a path that skipped FIND_SLOT validation) is enforced against the
  // fresh recomputed generation.
  if (
    decision.state !== 'override' &&
    admissionRef &&
    !admissionRef.consumedAt &&
    (admissionRef.machine !== machine ||
      admissionRef.pressureGeneration !== decision.evidence.generation)
  ) {
    return {
      outcome: 'rejected',
      machine,
      state: 'stale',
      code: 'PRESSURE_PREVIEW_STALE',
      reason: `Dispatch was previewed against pressure generation ${admissionRef.pressureGeneration} on ${admissionRef.machine}, but ${machine} is now at ${decision.evidence.generation ?? 'none'}; refresh the preview and dispatch against the fresh decision.`,
      causes: [],
      evidence: decision.evidence,
      overridable: false,
    };
  }
  return null;
}

/**
 * Pure execute-boundary decision composition:
 *  - a missing decision fails closed with PRESSURE_EVIDENCE_UNAVAILABLE;
 *  - an override bound to a different machine rejects with PRESSURE_OVERRIDE_MISMATCH;
 *  - a consumed override rejects with PRESSURE_OVERRIDE_CONSUMED;
 *  - a stale unconsumed preview reference rejects with PRESSURE_PREVIEW_STALE;
 *  - an accepted override is surfaced for audit persistence.
 */
export function resolveExecutePressureOutcome(input: {
  machine: string;
  decision: PressureAdmissionDecision | undefined;
  storedOverride?: PressureOverrideAudit;
  admissionRef?: PressureAdmissionReference;
  /**
   * Identity of the current DISPATCH engine attempt. A stored override that
   * was already consumed by a DIFFERENT attempt rejects with
   * PRESSURE_OVERRIDE_CONSUMED; the same attempt stays idempotent so a
   * provider retry inside one attempt does not double-spend the override.
   * Callers without an attempt context (engine pre-claim binds) omit it, so a
   * consumed override always rejects there.
   */
  attemptKey?: string;
}): ExecutePressureOutcome {
  const { machine, storedOverride, admissionRef, attemptKey } = input;
  const decision = input.decision;
  // Last guard before launch: a missing decision is never an admission. The
  // capture helper always returns an entry per requested machine, but this
  // pure boundary must fail closed on its own.
  if (!decision) {
    return { rejection: unavailablePressureRejection(machine), acceptedOverride: null };
  }
  if (decision.outcome === 'rejected') {
    if (decision.overridable && storedOverride && storedOverride.machine !== machine) {
      return {
        rejection: {
          ...decision,
          code: 'PRESSURE_OVERRIDE_MISMATCH',
          reason: `Override is bound to machine ${storedOverride.machine} but the dispatch targets ${machine}; submit a fresh override for this machine. ${decision.reason}`,
        },
        acceptedOverride: null,
      };
    }
    return { rejection: decision, acceptedOverride: null };
  }
  const admittedRejection = resolveAdmittedPressureRejection(
    machine,
    decision,
    storedOverride,
    admissionRef,
    attemptKey,
  );
  if (admittedRejection) {
    return { rejection: admittedRejection, acceptedOverride: null };
  }
  if (decision.state === 'override' && decision.override) {
    return { rejection: null, acceptedOverride: decision.override };
  }
  return { rejection: null, acceptedOverride: null };
}

/** Gateway-side consumption stamp for a validated preview identity. FIND_SLOT
 * applies this after its pre-claim admission passes; already-consumed refs
 * pass through unchanged so a retry cannot re-stamp a newer time. */
export function consumedPressureAdmissionRef(
  ref: PressureAdmissionReference,
): PressureAdmissionReference {
  return ref.consumedAt ? ref : { ...ref, consumedAt: new Date().toISOString() };
}
