import {
  HOST_PRESSURE_ADMISSION_MODES,
  type HostPressureAdmissionMode,
  type ProjectHostPressureAdmissionConfig,
} from '@farmslot/protocol';

import type { RawHostPressureAdmissionConfig } from './project-runtime-types.js';
import { isPlainObject } from './validation-helpers.js';

/** ADR-054 postures a project may configure retention for. */
export const POSTURE_RETENTION_BOUNDARIES = ['operator-wait', 'terminal'] as const;
export const POSTURE_RETENTIONS = ['retain', 'warm', 'stop'] as const;

export function validatePostureRetentionMap(
  raw: Record<string, string> | undefined,
  field: string,
  projectConfig: string,
  present: boolean,
): void {
  if (!present) return;
  if (!isPlainObject(raw)) {
    throw new Error(`${projectConfig}: ${field} must be an object`);
  }
  for (const [posture, retention] of Object.entries(raw)) {
    if (
      !POSTURE_RETENTION_BOUNDARIES.includes(
        posture as (typeof POSTURE_RETENTION_BOUNDARIES)[number],
      )
    ) {
      throw new Error(
        `${projectConfig}: ${field}."${posture}" is not a configurable posture (${POSTURE_RETENTION_BOUNDARIES.join(', ')})`,
      );
    }
    if (!POSTURE_RETENTIONS.includes(retention as (typeof POSTURE_RETENTIONS)[number])) {
      throw new Error(
        `${projectConfig}: ${field}."${posture}" must be ${POSTURE_RETENTIONS.join(', ')}`,
      );
    }
    // Terminal stops every run- and family-owned provider in dependency order,
    // bypassing keep-warm (ADR-054). A project cannot pin one open or warm past
    // the end of the run, so `stop` is the only meaningful value here.
    if (posture === 'terminal' && retention !== 'stop') {
      throw new Error(`${projectConfig}: ${field}."terminal" must be stop`);
    }
  }
}

export function normalizePostureRetentionMap(
  raw: Record<string, string> | undefined,
): Partial<Record<'operator-wait' | 'terminal', 'retain' | 'warm' | 'stop'>> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const normalized: Partial<Record<'operator-wait' | 'terminal', 'retain' | 'warm' | 'stop'>> = {};
  for (const boundary of POSTURE_RETENTION_BOUNDARIES) {
    const value = raw[boundary];
    if (POSTURE_RETENTIONS.includes(value as (typeof POSTURE_RETENTIONS)[number])) {
      normalized[boundary] = value as 'retain' | 'warm' | 'stop';
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

/** Percent thresholds are 1..100; the load multiplier is load average over
 * cores, so it is only bounded below. */
function validatePressurePercent(
  value: unknown,
  field: string,
  projectConfig: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 100) {
    throw new Error(`${projectConfig}: ${field} must be a number greater than 0 and at most 100`);
  }
  return value;
}

export function validateHostPressureAdmission(
  raw: RawHostPressureAdmissionConfig | undefined,
  projectConfig: string,
): void {
  if (raw === undefined) return;
  const field = 'runtime_capabilities.host_pressure_admission';
  if (!isPlainObject(raw)) {
    throw new Error(`${projectConfig}: ${field} must be an object`);
  }
  if (raw.mode === undefined) {
    throw new Error(
      `${projectConfig}: ${field}.mode is required (${HOST_PRESSURE_ADMISSION_MODES.join(', ')})`,
    );
  }
  if (!HOST_PRESSURE_ADMISSION_MODES.includes(raw.mode as HostPressureAdmissionMode)) {
    throw new Error(
      `${projectConfig}: ${field}.mode must be ${HOST_PRESSURE_ADMISSION_MODES.join(', ')}`,
    );
  }
  if (raw.load1_critical_multiplier !== undefined) {
    const value = raw.load1_critical_multiplier;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new Error(
        `${projectConfig}: ${field}.load1_critical_multiplier must be a positive number`,
      );
    }
  }
  validatePressurePercent(raw.cpu_critical_percent, `${field}.cpu_critical_percent`, projectConfig);
  validatePressurePercent(
    raw.memory_critical_percent,
    `${field}.memory_critical_percent`,
    projectConfig,
  );
  validatePressurePercent(
    raw.disk_critical_percent,
    `${field}.disk_critical_percent`,
    projectConfig,
  );
}

/**
 * Absent stays absent: the gateway applies the `off` default itself, so a
 * project that never declared the block is distinguishable from one that
 * opted out explicitly. An unrecognized mode is dropped rather than passed
 * through — `validateHostPressureAdmission` already rejects it, and a mode
 * nobody understands must never fall through as an enforcing one.
 */
export function normalizeRawHostPressureAdmission(
  raw: RawHostPressureAdmissionConfig | undefined,
): ProjectHostPressureAdmissionConfig | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (!HOST_PRESSURE_ADMISSION_MODES.includes(raw.mode as HostPressureAdmissionMode)) {
    return undefined;
  }
  const positive = (value: number | undefined, max?: number): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 && (!max || value <= max)
      ? value
      : undefined;
  const load1 = positive(raw.load1_critical_multiplier);
  const cpu = positive(raw.cpu_critical_percent, 100);
  const memory = positive(raw.memory_critical_percent, 100);
  const disk = positive(raw.disk_critical_percent, 100);
  return {
    mode: raw.mode as HostPressureAdmissionMode,
    ...(load1 !== undefined ? { load1CriticalMultiplier: load1 } : {}),
    ...(cpu !== undefined ? { cpuCriticalPercent: cpu } : {}),
    ...(memory !== undefined ? { memoryCriticalPercent: memory } : {}),
    ...(disk !== undefined ? { diskCriticalPercent: disk } : {}),
  };
}
