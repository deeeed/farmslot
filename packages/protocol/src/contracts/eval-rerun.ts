/** How a trial's problem text was produced from its ticket. */
export type EvalPromptOrigin = 'verbatim-scrubbed' | 'minimal-sanitized';

export function isEvalPromptOrigin(value: unknown): value is EvalPromptOrigin {
  return value === 'verbatim-scrubbed' || value === 'minimal-sanitized';
}

/** What must match, or be reported, when a trial is rerun or compared across waves. */
export interface EvalRerunDimensions {
  waveId?: string;
  mmHarnessVersion?: string;
  skillsSha?: string;
  farmslotSha?: string;
  host?: string;
  /** The worker finished without a nudge or operator message. */
  strictUnnudged?: boolean;
  assertionsPassed?: number;
  assertionsTotal?: number;
  visualCount?: number;
  promptOrigin?: EvalPromptOrigin;
  /** Occurrences by friction kind, for example `recipe-retry` or `tool-refused`. */
  frictionCounts?: Record<string, number>;
}

const isText = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
const isCount = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;

const DIMENSION_CHECKS: Record<keyof EvalRerunDimensions, (value: unknown) => boolean> = {
  waveId: isText,
  mmHarnessVersion: isText,
  skillsSha: isText,
  farmslotSha: isText,
  host: isText,
  strictUnnudged: (value) => typeof value === 'boolean',
  assertionsPassed: isCount,
  assertionsTotal: isCount,
  visualCount: isCount,
  promptOrigin: isEvalPromptOrigin,
  frictionCounts: (value) =>
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every(isCount),
};

/** The dimensions recorded in `value`, with null read as absent; null when one is malformed. */
export function parseEvalRerunDimensions(
  value: Record<string, unknown>,
): EvalRerunDimensions | null {
  const recorded = Object.entries(DIMENSION_CHECKS).filter(([key]) => value[key] != null);
  if (recorded.some(([key, valid]) => !valid(value[key]))) return null;
  const parsed: EvalRerunDimensions = Object.fromEntries(
    recorded.map(([key]) => [key, value[key]]),
  );
  const { assertionsPassed, assertionsTotal } = parsed;
  return assertionsPassed !== undefined &&
    assertionsTotal !== undefined &&
    assertionsPassed > assertionsTotal
    ? null
    : parsed;
}
