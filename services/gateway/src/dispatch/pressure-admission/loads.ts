import {
  isRecord,
  type PressureAdmissionDecision,
  type PressureAdmissionRejected,
  type Run,
} from '@farmslot/protocol';

const CPU_IDLE_CONFIG_KEY = 'FARMSLOT_AUTOMATIC_CPU_IDLE_MIN_PERCENT_BY_MACHINE';

/** Gateway-owned per-machine placement configuration, separate from opt-in refusal. */
export function resolveAutomaticSlotIdleMinimums(
  env: NodeJS.ProcessEnv = process.env,
): Readonly<Record<string, number>> {
  const raw = env[CPU_IDLE_CONFIG_KEY]?.trim();
  if (!raw) return {};
  const value: unknown = JSON.parse(raw);
  if (!isRecord(value)) throw new Error(`${CPU_IDLE_CONFIG_KEY} must be a JSON object`);
  return Object.fromEntries(
    Object.entries(value).map(([machine, minimum]) => {
      if (typeof minimum !== 'number' || !Number.isFinite(minimum) || minimum < 0 || minimum > 100)
        throw new Error(`${CPU_IDLE_CONFIG_KEY}.${machine} must be a percentage in [0, 100]`);
      return [machine, minimum];
    }),
  );
}

/** Current CPU idle used for placement, independent of opt-in dispatch refusal. */
export interface AutomaticSlotLoad {
  cpuIdlePercent: number | null;
  sampledAt: string | null;
  threshold: number;
  skipped: boolean;
  reason: string;
}

/** Evaluate caller intent before internal recovery or spread narrows the scope. */
export function isPinnedSlotSelection(
  selection: Partial<Pick<Run, 'slotId' | 'allowedSlots'>>,
): boolean {
  return Boolean(selection.slotId) || selection.allowedSlots?.length === 1;
}

export function automaticSlotLoads(
  decisions: ReadonlyMap<string, PressureAdmissionDecision>,
  minimums: Readonly<Record<string, number>> = resolveAutomaticSlotIdleMinimums(),
  pinned = false,
): ReadonlyMap<string, AutomaticSlotLoad> {
  return new Map(
    [...decisions].map(([machine, decision]) => {
      const sample = decision.evidence.samples.at(-1);
      const code = decision.outcome === 'rejected' ? decision.code : decision.advisory?.code;
      // Restored/offline/stale history remains charts-only even when refusal is disabled.
      const usable = code !== 'PRESSURE_EVIDENCE_UNAVAILABLE' && code !== 'PRESSURE_EVIDENCE_STALE';
      const cpuIdlePercent = usable && sample ? 100 - sample.cpu * 100 : null;
      const threshold = minimums[machine] ?? 15;
      const busy = cpuIdlePercent !== null && cpuIdlePercent < threshold;
      const skipped = busy && !pinned;
      const summary = `Machine ${machine} CPU idle ${cpuIdlePercent?.toFixed(2)}% ${busy ? '<' : '>='} ${threshold.toFixed(2)}%`;
      return [
        machine,
        {
          cpuIdlePercent,
          sampledAt: cpuIdlePercent !== null ? sample!.collectedAt : null,
          threshold,
          skipped,
          reason:
            cpuIdlePercent === null
              ? `Machine ${machine} has no current CPU-idle sample; use existing slot ranking.`
              : busy && pinned
                ? `Warning: ${summary}; explicitly pinned slot, dispatch continues.`
                : `${summary}${skipped ? '; skipped for automatic selection' : '; eligible, prefer higher idle'}.`,
        },
      ];
    }),
  );
}

/** Error code carried by pressure-rejected dispatch attempts. */
export const PRESSURE_ADMISSION_REJECTED_CODE = 'PRESSURE_ADMISSION_REJECTED';

export class PressureAdmissionRejectedError extends Error {
  public readonly code = PRESSURE_ADMISSION_REJECTED_CODE;
  constructor(public readonly decision: PressureAdmissionRejected) {
    super(formatPressureRejection(decision));
    this.name = 'PressureAdmissionRejectedError';
  }
}

/** Compact operator-facing summary used in thrown errors and step details. */
export function formatPressureRejection(decision: PressureAdmissionRejected): string {
  const causes = decision.causes
    .slice(0, 3)
    .map(
      (cause) => `${cause.process} (${cause.classification}, ${cause.cpuPercent.toFixed(0)}% cpu)`,
    )
    .join(', ');
  return `[${decision.code}] ${decision.reason}${causes ? ` Top causes: ${causes}.` : ''}`;
}
