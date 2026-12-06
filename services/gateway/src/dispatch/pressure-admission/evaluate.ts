import type {
  NodePressureHistorySample,
  PressureAdmissionCause,
  PressureAdmissionDecision,
  PressureAdmissionEvidence,
  PressureAdmissionRejected,
  PressureAdmissionSample,
  PressureDispatchOverride,
  ResourcePressureMachine,
} from '@farmslot/protocol';

import {
  isPressureSampleCritical,
  isValidPressureSample,
  type PressureAdmissionConfig,
  pressureGenerationForSample,
  resolvePressureAdmissionConfig,
} from './config.js';

function toEvidenceSample(
  sample: NodePressureHistorySample,
  config: PressureAdmissionConfig,
): PressureAdmissionSample {
  return {
    collectedAt: sample.collectedAt,
    ...(sample.generation !== undefined ? { generation: sample.generation } : {}),
    ...(sample.sampleId !== undefined ? { sampleId: sample.sampleId } : {}),
    cpu: sample.pressure.cpu,
    memory: sample.pressure.memory,
    disk: sample.pressure.disk,
    ...(sample.pressure.load1 !== undefined ? { load1: sample.pressure.load1 } : {}),
    critical: isPressureSampleCritical(sample, config),
  };
}

function cleanupEligibleClassification(classification: string): boolean {
  // Unknown/manual ownership explains pressure but is never a cleanup target;
  // active is someone's live work. Only retained/stale managed trees qualify.
  return classification === 'retained' || classification === 'stale';
}

function buildCauses(
  capture: ResourcePressureMachine | undefined,
  config: PressureAdmissionConfig,
): PressureAdmissionCause[] {
  if (!capture) return [];
  return capture.processAttribution.groups.slice(0, config.maxCauses).map((group) => ({
    process: group.topExecutable.split('/').at(-1) || group.topExecutable,
    processCount: group.processCount,
    cpuPercent: group.cpuPercent,
    rssBytes: group.rssBytes,
    classification: group.classification,
    confidence: group.confidence,
    ...(group.slotId ? { slotId: group.slotId } : {}),
    ...(group.runId ? { runId: group.runId } : {}),
    cleanupEligible: cleanupEligibleClassification(group.classification),
  }));
}

function buildEvidence(
  machine: string,
  history: NodePressureHistorySample[],
  config: PressureAdmissionConfig,
  now: number,
): PressureAdmissionEvidence {
  const tail = history.slice(-config.evidenceSampleWindow);
  const latest = history.at(-1);
  let consecutive = 0;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    if (!isPressureSampleCritical(history[index], config)) break;
    consecutive += 1;
  }
  return {
    machine,
    generation: pressureGenerationForSample(machine, latest),
    evaluatedAt: new Date(now).toISOString(),
    samples: tail.map((sample) => toEvidenceSample(sample, config)),
    consecutiveCriticalSamples: consecutive,
    requiredConsecutiveCriticalSamples: config.minConsecutiveCriticalSamples,
    staleAfterMs: config.staleAfterMs,
    latestSampleAt: latest?.collectedAt ?? null,
  };
}

function buildRejection(
  machine: string,
  capture: ResourcePressureMachine | undefined,
  config: PressureAdmissionConfig,
  state: PressureAdmissionRejected['state'],
  code: PressureAdmissionRejected['code'],
  reason: string,
  overridable: boolean,
  evidence: PressureAdmissionEvidence,
): PressureAdmissionRejected {
  return {
    outcome: 'rejected',
    machine,
    state,
    code,
    reason,
    causes: buildCauses(capture, config),
    evidence,
    overridable,
  };
}

function decideWithoutOverride(
  machine: string,
  capture: ResourcePressureMachine | undefined,
  config: PressureAdmissionConfig,
  now: number,
): PressureAdmissionDecision {
  const rawHistory = capture?.history ?? [];
  const history = rawHistory.filter((sample) => isValidPressureSample(sample, now));
  const droppedInvalid = rawHistory.length - history.length;
  const evidence = buildEvidence(machine, history, config, now);
  const reject = (
    state: PressureAdmissionRejected['state'],
    code: PressureAdmissionRejected['code'],
    reason: string,
    overridable: boolean,
  ) => buildRejection(machine, capture, config, state, code, reason, overridable, evidence);

  if (!capture) {
    return reject(
      'unavailable',
      'PRESSURE_EVIDENCE_UNAVAILABLE',
      `No pressure evidence is available for machine ${machine}; dispatch admission fails closed.`,
      false,
    );
  }
  // Admission requires a POSITIVELY online machine. `online: null` means the
  // node has not (re)connected this boot — restored history is charts-only
  // then, even if its ring looks green or critical.
  if (capture.online !== true) {
    return reject(
      'unavailable',
      'PRESSURE_EVIDENCE_UNAVAILABLE',
      capture.online === false
        ? `Machine ${machine} is offline; dispatch admission fails closed.`
        : `Machine ${machine} has not reconnected since the gateway started; restored history is charts-only and dispatch admission fails closed.`,
      false,
    );
  }
  // Online alone is not enough: a node flips online at reconnect BEFORE its
  // first new sample, so a restored ring could otherwise authorize.
  // Admission requires the ring itself to be live this boot.
  if (capture.historyFreshness?.source !== 'live') {
    return reject(
      'unavailable',
      'PRESSURE_EVIDENCE_UNAVAILABLE',
      `Machine ${machine} has no live pressure sample this gateway session (history source: ${capture.historyFreshness?.source ?? 'unknown'}); restored history is charts-only and dispatch admission fails closed.`,
      false,
    );
  }
  const latest = history.at(-1);
  if (!latest) {
    return reject(
      'unavailable',
      'PRESSURE_EVIDENCE_UNAVAILABLE',
      droppedInvalid > 0
        ? `Machine ${machine} has no valid pressure samples (${droppedInvalid} malformed sample(s) excluded); dispatch admission fails closed.`
        : `Machine ${machine} has no pressure samples yet; dispatch admission fails closed.`,
      false,
    );
  }
  const ageMs = now - Date.parse(latest.collectedAt);
  if (!Number.isFinite(ageMs) || ageMs > config.staleAfterMs) {
    return reject(
      'stale',
      'PRESSURE_EVIDENCE_STALE',
      `Newest pressure sample for machine ${machine} is ${Number.isFinite(ageMs) ? `${Math.round(ageMs / 1000)}s old` : 'unreadable'} (limit ${Math.round(config.staleAfterMs / 1000)}s); dispatch admission fails closed until fresh samples arrive.`,
      false,
    );
  }
  if (evidence.consecutiveCriticalSamples >= config.minConsecutiveCriticalSamples) {
    return reject(
      'sustained-critical',
      'PRESSURE_SUSTAINED_CRITICAL',
      `Machine ${machine} has been critical for ${evidence.consecutiveCriticalSamples} consecutive samples (threshold ${config.minConsecutiveCriticalSamples}); new dispatches are rejected until pressure recedes or an operator overrides this one dispatch.`,
      true,
    );
  }
  if (isPressureSampleCritical(latest, config)) {
    return { outcome: 'admitted', machine, state: 'transient', evidence };
  }
  return { outcome: 'admitted', machine, state: 'green', evidence };
}

function applyPressureOverride(
  machine: string,
  rejection: PressureAdmissionRejected,
  override: PressureDispatchOverride,
  principalId: string,
  now: number,
): PressureAdmissionDecision {
  const evidence = rejection.evidence;
  if (!rejection.overridable) {
    return {
      ...rejection,
      reason: `${rejection.reason} The submitted override was ignored: this rejection fails closed and cannot be overridden.`,
    };
  }
  if (override.machine !== machine) {
    return {
      ...rejection,
      code: 'PRESSURE_OVERRIDE_MISMATCH',
      reason: `Override is bound to machine ${override.machine} but the dispatch targets ${machine}; submit a fresh override for this machine.`,
    };
  }
  if (!override.reason.trim()) {
    return {
      ...rejection,
      code: 'PRESSURE_OVERRIDE_REASON_REQUIRED',
      reason: 'Override requires a non-empty operator reason.',
    };
  }
  if (!evidence.generation || override.pressureGeneration !== evidence.generation) {
    return {
      ...rejection,
      code: 'PRESSURE_OVERRIDE_STALE',
      reason: `Override was issued against pressure generation ${override.pressureGeneration} but the machine is now at ${evidence.generation ?? 'none'}; review the fresh decision and re-submit the override deliberately.`,
    };
  }
  return {
    outcome: 'admitted',
    machine,
    state: 'override',
    evidence,
    override: {
      machine,
      pressureGeneration: override.pressureGeneration,
      reason: override.reason.trim(),
      // Guarded non-null at the top of evaluatePressureAdmission.
      principalId,
      requestedAt: new Date(now).toISOString(),
      scope: 'single-dispatch',
    },
  };
}

export interface EvaluatePressureAdmissionInput {
  machine: string;
  /** One captured snapshot; every slot on the machine shares this evidence. */
  capture: ResourcePressureMachine | undefined;
  config?: PressureAdmissionConfig;
  /** Explicit one-dispatch override to validate against the current generation. */
  override?: PressureDispatchOverride;
  /**
   * Authenticated origin recorded on an accepted override. Required whenever
   * `override` is set — the policy is pure and never resolves ambient auth
   * context itself. Trusted in-process callers pass 'system' explicitly.
   */
  principalId?: string;
  now?: number;
}

/**
 * The single admission policy — pure over the given capture, with no fixture
 * or environment awareness. Fails closed when authoritative health data is
 * unavailable, the machine is not positively online, or evidence is stale;
 * distinguishes transient from sustained critical pressure by consecutive
 * valid samples in the bounded ring; and admits a rejected machine only
 * through a fresh, generation-bound, principal-audited override.
 */
export function evaluatePressureAdmission(
  input: EvaluatePressureAdmissionInput,
): PressureAdmissionDecision {
  const config = input.config ?? resolvePressureAdmissionConfig();
  const now = input.now ?? Date.now();
  const { machine, capture } = input;
  if (input.override && !input.principalId) {
    throw new Error(
      'evaluatePressureAdmission: principalId is required when validating an override — resolve the authenticated origin at the call site',
    );
  }
  const base = decideWithoutOverride(machine, capture, config, now);
  if (base.outcome === 'admitted' || !input.override) return base;
  return applyPressureOverride(machine, base, input.override, input.principalId!, now);
}
