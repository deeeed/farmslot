// pressure-admission/config.ts — one sustained-pressure dispatch admission policy
// (MANUAL-000109), consumed by dispatch.candidates, dispatch.preview, queue
// selection, FIND_SLOT bindings, and dispatch execution.
//
// The policy (`evaluatePressureAdmission`) is PURE over one captured
// ResourcePressureMachine. Every admission read evaluates in-memory
// health/history and the last attribution already produced by an explicit
// resource snapshot. It never resolves slot resources or queries tmux. Nothing
// here samples processes, builds a second history ring, or mutates existing
// work; a rejection only withholds a NEW dispatch. All thresholds live here;
// clients render the resulting decision verbatim.

import {
  DEFAULT_PRESSURE_STALE_AFTER_MS,
  type NodePressureHistorySample,
} from '@farmslot/protocol';

import { resolveAutomaticSlotIdleMinimums } from './loads.js';

export interface PressureAdmissionConfig {
  /** Normalized (0..1) per-dimension critical thresholds for one sample. */
  cpuCritical: number;
  memoryCritical: number;
  diskCritical: number;
  /** Load average over cores; >1 means more runnable work than cores. */
  load1Critical: number;
  /** Consecutive critical samples in the bounded ring before rejection. */
  minConsecutiveCriticalSamples: number;
  /** Newest sample older than this fails closed as stale evidence. */
  staleAfterMs: number;
  /** Ring tail carried on decision evidence for operators. */
  evidenceSampleWindow: number;
  /** Attributed causes carried on a rejection. */
  maxCauses: number;
  /**
   * Validation-only fixture machine. Consumed by the CAPTURE ADAPTER (never
   * the pure policy): the adapter substitutes a synthetic online capture with
   * a sustained-critical ring for this exact machine, and stamps the
   * resulting evidence `validationFixture: true`. Enabled only via
   * FARMSLOT_PRESSURE_VALIDATION_FIXTURE_MACHINE on the gateway process; it
   * cannot be reached from any RPC input.
   */
  validationFixtureMachine: string | null;
}

const DEFAULT_CONFIG: PressureAdmissionConfig = {
  cpuCritical: 0.9,
  memoryCritical: 0.9,
  diskCritical: 0.95,
  load1Critical: 1.5,
  minConsecutiveCriticalSamples: 3,
  // Node metrics beat every 30s; five missed beats means the evidence no
  // longer describes the machine that would host the new worker. Shared with
  // the history-freshness metadata on resource.pressure.snapshot.
  staleAfterMs: DEFAULT_PRESSURE_STALE_AFTER_MS,
  evidenceSampleWindow: 8,
  maxCauses: 5,
  validationFixtureMachine: null,
};

/** Node clocks can drift; a sample this far in the future is malformed data,
 * not skew, and is excluded from evaluation. */
const FUTURE_SAMPLE_SKEW_MS = 30_000;

type EnvNumberOptions = { integer?: boolean; max?: number };

/** Why a value is unusable, or null when it is fine. Pure: no throw, no log. */
function envNumberProblem(
  env: NodeJS.ProcessEnv,
  key: string,
  options?: EnvNumberOptions,
): string | null {
  const raw = env[key]?.trim();
  if (!raw) return null;
  const parsed = Number(raw);
  if (
    !Number.isFinite(parsed) ||
    parsed <= 0 ||
    (options?.integer && !Number.isInteger(parsed)) ||
    (options?.max !== undefined && parsed > options.max)
  ) {
    const bound = options?.max !== undefined ? ` no greater than ${options.max}` : '';
    return `${key} must be a positive ${options?.integer ? 'integer' : 'number'}${bound}, got '${raw}'`;
  }
  return null;
}

const warnedEnvNumbers = new Set<string>();

/**
 * Read one threshold override, falling back to the default when the value is
 * unusable.
 *
 * Deliberately does NOT throw: config is resolved on every admission read,
 * including the unenforced path that only needs it to describe evidence.
 * Throwing here turned a typo in one threshold into a failure of every read,
 * including the ones an operator would use to diagnose it. The gateway refuses
 * to start on a bad value instead — see assertPressureAdmissionConfigValid.
 */
function envNumber(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  options?: EnvNumberOptions,
): number {
  const problem = envNumberProblem(env, key, options);
  if (problem) {
    if (!warnedEnvNumbers.has(problem)) {
      warnedEnvNumbers.add(problem);
      console.error(`[pressure-admission] ignoring ${problem}`);
    }
    return fallback;
  }
  const raw = env[key]?.trim();
  return raw ? Number(raw) : fallback;
}

/**
 * Fail-loud gate, called once at gateway startup, for every FARMSLOT_PRESSURE_*
 * threshold override. Reports all of them at once so an operator fixes their
 * environment in one pass.
 */
export function assertPressureAdmissionConfigValid(env: NodeJS.ProcessEnv = process.env): void {
  const problems = [
    envNumberProblem(env, 'FARMSLOT_PRESSURE_CPU_CRITICAL', { max: 1 }),
    envNumberProblem(env, 'FARMSLOT_PRESSURE_MEMORY_CRITICAL', { max: 1 }),
    envNumberProblem(env, 'FARMSLOT_PRESSURE_DISK_CRITICAL', { max: 1 }),
    envNumberProblem(env, 'FARMSLOT_PRESSURE_LOAD1_CRITICAL'),
    envNumberProblem(env, 'FARMSLOT_PRESSURE_MIN_CONSECUTIVE_CRITICAL', { integer: true }),
    envNumberProblem(env, 'FARMSLOT_PRESSURE_STALE_AFTER_MS'),
  ].filter((problem): problem is string => problem !== null);
  if (problems.length > 0) throw new Error(problems.join('; '));
  resolveAutomaticSlotIdleMinimums(env);
}

/** Centralized, env-overridable thresholds. Resolved per evaluation batch. */
export function resolvePressureAdmissionConfig(
  env: NodeJS.ProcessEnv = process.env,
): PressureAdmissionConfig {
  return {
    cpuCritical: envNumber(env, 'FARMSLOT_PRESSURE_CPU_CRITICAL', DEFAULT_CONFIG.cpuCritical, {
      max: 1,
    }),
    memoryCritical: envNumber(
      env,
      'FARMSLOT_PRESSURE_MEMORY_CRITICAL',
      DEFAULT_CONFIG.memoryCritical,
      { max: 1 },
    ),
    diskCritical: envNumber(env, 'FARMSLOT_PRESSURE_DISK_CRITICAL', DEFAULT_CONFIG.diskCritical, {
      max: 1,
    }),
    load1Critical: envNumber(env, 'FARMSLOT_PRESSURE_LOAD1_CRITICAL', DEFAULT_CONFIG.load1Critical),
    minConsecutiveCriticalSamples: envNumber(
      env,
      'FARMSLOT_PRESSURE_MIN_CONSECUTIVE_CRITICAL',
      DEFAULT_CONFIG.minConsecutiveCriticalSamples,
      { integer: true },
    ),
    staleAfterMs: envNumber(env, 'FARMSLOT_PRESSURE_STALE_AFTER_MS', DEFAULT_CONFIG.staleAfterMs),
    evidenceSampleWindow: DEFAULT_CONFIG.evidenceSampleWindow,
    maxCauses: DEFAULT_CONFIG.maxCauses,
    validationFixtureMachine: env.FARMSLOT_PRESSURE_VALIDATION_FIXTURE_MACHINE?.trim() || null,
  };
}

export function isPressureSampleCritical(
  sample: Pick<NodePressureHistorySample, 'pressure'>,
  config: PressureAdmissionConfig,
): boolean {
  const p = sample.pressure;
  return (
    p.cpu >= config.cpuCritical ||
    p.memory >= config.memoryCritical ||
    p.disk >= config.diskCritical ||
    (p.load1 !== undefined && p.load1 >= config.load1Critical)
  );
}

function ratioInRange(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

/**
 * A sample the policy may trust: ratios in [0,1], nonnegative load values,
 * parseable timestamp that is not future-dated beyond clock-skew tolerance.
 * Malformed samples are excluded from evaluation and evidence so garbage in
 * the ring can neither fake criticality nor mask it.
 */
export function isValidPressureSample(sample: NodePressureHistorySample, now: number): boolean {
  const collectedAtMs = Date.parse(sample.collectedAt);
  if (!Number.isFinite(collectedAtMs) || collectedAtMs > now + FUTURE_SAMPLE_SKEW_MS) return false;
  const p = sample.pressure;
  if (!ratioInRange(p.cpu) || !ratioInRange(p.memory) || !ratioInRange(p.disk)) return false;
  if (p.load1 !== undefined && (!Number.isFinite(p.load1) || p.load1 < 0)) return false;
  if (p.load5 !== undefined && (!Number.isFinite(p.load5) || p.load5 < 0)) return false;
  return true;
}

/** Preview identity: opaque digest of the newest sample in the ring. */
export function pressureGenerationForSample(
  machine: string,
  sample: NodePressureHistorySample | undefined,
): string | null {
  if (!sample) return null;
  return `${machine}|${sample.generation ?? 'gauge'}|${sample.sampleId ?? '-'}|${sample.collectedAt}`;
}
