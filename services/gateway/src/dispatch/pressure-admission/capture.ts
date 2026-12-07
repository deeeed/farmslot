import type {
  NodePressureHistorySample,
  PressureAdmissionDecision,
  PressureDispatchOverride,
  ResourcePressureMachine,
} from '@farmslot/protocol';

import {
  getMachineHealth,
  getMachinePressureHistory,
  getMachinePressureHistoryFreshness,
} from '../../fleet/node-health.js';
import { getCachedMachinePressureAttribution } from '../../fleet/pressure-attribution-cache.js';
import { isPressureAdmissionEnabled } from '../pressure-admission-control.js';

import { type PressureAdmissionConfig, resolvePressureAdmissionConfig } from './config.js';
import { evaluatePressureAdmission } from './evaluate.js';

// ─── Capture adapters ───

/**
 * The gate is off: every machine is admitted, whatever the ring says.
 *
 * The policy still RUNS — the reads are pure and in-memory — so the decision
 * carries real evidence and, when the policy would have rejected, an advisory
 * describing what an enabled gate would have done. Enforcement is what the
 * switch removes, not visibility. Every consumer keys refusal off
 * `outcome === 'rejected'` and skips the override/preview guards on
 * `state === 'disabled'`, so nothing downstream can turn this back into a
 * refusal.
 */
function unenforcedDecision(
  machine: string,
  config: PressureAdmissionConfig,
  now: number,
): PressureAdmissionDecision {
  const decision = evaluateForMachine(machine, historyOnlyCapture(machine), config, now);
  if (decision.outcome === 'admitted') {
    return { ...decision, state: 'disabled', enforced: false };
  }
  return {
    outcome: 'admitted',
    machine,
    state: 'disabled',
    evidence: decision.evidence,
    enforced: false,
    advisory: { code: decision.code, reason: decision.reason, causes: decision.causes },
  };
}

/** In-memory capture: pure reads of the ring, machine health, and freshness. */
function historyOnlyCapture(machine: string): ResourcePressureMachine {
  const health = getMachineHealth(machine);
  const cachedAttribution = getCachedMachinePressureAttribution(machine);
  return {
    machine,
    online: health?.online ?? null,
    headroom: health?.headroom ?? 'unknown',
    severity: 'ok',
    concerns: [],
    history: getMachinePressureHistory(machine),
    historyFreshness: getMachinePressureHistoryFreshness(machine),
    processAttribution: cachedAttribution ?? {
      unavailableReason:
        'No cached process attribution is available; open resource details for an explicit snapshot.',
      truncated: false,
      ancestryTruncated: false,
      sampledProcesses: 0,
      totalProcesses: 0,
      maxEntries: 0,
      omittedGroups: 0,
      classCounts: { active: 0, retained: 0, stale: 0, manual: 0, unknown: 0 },
      managedGroupCount: 0,
      managedClassCounts: { active: 0, retained: 0, stale: 0, manual: 0, unknown: 0 },
      groups: [],
    },
    slots: { total: 0, ready: 0, busy: 0, working: 0, manual: 0, disabled: 0 },
    resources: {
      total: 0,
      byStatus: { unknown: 0, running: 0, stopped: 0, error: 0, stale: 0 },
      cleanupCandidates: 0,
    },
  };
}

/**
 * Validation-only fixture capture: a synthetic ONLINE machine whose ring is
 * sustained-critical, fed to the unmodified production policy by the explicit
 * env-controlled adapter. The sample anchor is quantized so the resulting
 * generation stays stable long enough to bind and exercise an override.
 */
function validationFixtureCapture(
  machine: string,
  config: PressureAdmissionConfig,
  now: number,
): ResourcePressureMachine {
  // 60s-quantized anchor: at most 60s old (inside the 150s freshness window)
  // and stable long enough to bind and exercise an override. The whole
  // sequence is generated chronologically FROM the anchor so ordering can
  // never interleave with unrelated timestamps.
  const anchorMs = Math.floor(now / 60_000) * 60_000;
  const samples: NodePressureHistorySample[] = Array.from(
    { length: config.minConsecutiveCriticalSamples },
    (_, index) => ({
      generation: 'validation-fixture',
      sampleId: index,
      collectedAt: new Date(
        anchorMs - (config.minConsecutiveCriticalSamples - 1 - index) * 1_000,
      ).toISOString(),
      pressure: {
        cpu: config.cpuCritical,
        memory: config.memoryCritical,
        disk: config.diskCritical,
        load1: config.load1Critical,
      },
      cpuPercent: config.cpuCritical * 100,
      memoryPercent: config.memoryCritical * 100,
      diskPercent: config.diskCritical * 100,
      loadAvg1: config.load1Critical,
      loadAvg5: config.load1Critical,
    }),
  );
  return {
    machine,
    online: true,
    headroom: 'red',
    severity: 'critical',
    concerns: [],
    historyFreshness: {
      source: 'live',
      latestSampleAt: samples.at(-1)?.collectedAt ?? null,
      ageMs: Math.max(0, now - anchorMs),
      stale: false,
    },
    history: samples,
    processAttribution: {
      unavailableReason: 'Validation fixture has no process attribution.',
      truncated: false,
      ancestryTruncated: false,
      sampledProcesses: 0,
      totalProcesses: 0,
      maxEntries: 0,
      omittedGroups: 0,
      classCounts: { active: 0, retained: 0, stale: 0, manual: 0, unknown: 0 },
      managedGroupCount: 0,
      managedClassCounts: { active: 0, retained: 0, stale: 0, manual: 0, unknown: 0 },
      groups: [],
    },
    slots: { total: 0, ready: 0, busy: 0, working: 0, manual: 0, disabled: 0 },
    resources: {
      total: 0,
      byStatus: { unknown: 0, running: 0, stopped: 0, error: 0, stale: 0 },
      cleanupCandidates: 0,
    },
  };
}

function stampValidationFixture(decision: PressureAdmissionDecision): PressureAdmissionDecision {
  return { ...decision, evidence: { ...decision.evidence, validationFixture: true } };
}

function evaluateForMachine(
  machine: string,
  capture: ResourcePressureMachine | undefined,
  config: PressureAdmissionConfig,
  now: number,
  options?: { override?: PressureDispatchOverride; principalId?: string },
): PressureAdmissionDecision {
  const fixture = config.validationFixtureMachine === machine;
  const decision = evaluatePressureAdmission({
    machine,
    capture: fixture ? validationFixtureCapture(machine, config, now) : capture,
    config,
    now,
    // The override applies only to the machine it names — other machines keep
    // their own base decision. The preview/execute boundaries report a
    // mismatch when the SELECTED machine differs from the override's.
    ...(options?.override?.machine === machine ? { override: options.override } : {}),
    ...(options?.principalId ? { principalId: options.principalId } : {}),
  });
  return fixture ? stampValidationFixture(decision) : decision;
}

type PressureCaptureOptions = {
  override?: PressureDispatchOverride;
  principalId?: string;
  config?: PressureAdmissionConfig;
};

function captureInMemoryPressureAdmissionDecisions(
  machines: string[],
  options?: PressureCaptureOptions,
): Map<string, PressureAdmissionDecision> {
  const uniqueMachines = [...new Set(machines)];
  if (uniqueMachines.length === 0) return new Map();
  const now = Date.now();
  const config = options?.config ?? resolvePressureAdmissionConfig();
  // Opt-in switch, off by default: every machine is admitted with
  // state='disabled', carrying the evidence as an advisory. Sampling, history,
  // and charts are unaffected either way; only dispatch prevention pauses.
  if (!isPressureAdmissionEnabled()) {
    return new Map(
      uniqueMachines.map((machine) => [machine, unenforcedDecision(machine, config, now)]),
    );
  }
  return new Map(
    uniqueMachines.map((machine) => [
      machine,
      evaluateForMachine(machine, historyOnlyCapture(machine), config, now, options),
    ]),
  );
}

/** Standard admission capture over in-memory history and cached attribution. */
export function capturePressureAdmissionDecisions(
  machines: string[],
  options?: PressureCaptureOptions,
): Map<string, PressureAdmissionDecision> {
  return captureInMemoryPressureAdmissionDecisions(machines, options);
}

/**
 * Synchronous lightweight capture for high-frequency automatic paths (queue
 * ticks, engine binds, execution): identical policy and kill switch, pure
 * in-memory reads, never the heavy snapshot or fresh attribution work.
 */
export function capturePressureAdmissionDecisionsLightweight(
  machines: string[],
  options?: PressureCaptureOptions,
): Map<string, PressureAdmissionDecision> {
  return captureInMemoryPressureAdmissionDecisions(machines, options);
}
