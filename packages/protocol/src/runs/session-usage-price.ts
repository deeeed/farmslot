import type { RunnerSessionUsage } from '../contracts/runs.js';
import type { NativeTurnTokens } from '../rpc/native-session.js';

/**
 * Gemini API reference rates, USD per million tokens: input, output (thinking included) and
 * implicit-cache reads. Gemini charges no cache write; written tokens bill as input.
 */
export interface GeminiReferenceRates {
  input: number;
  output: number;
  cacheRead: number;
}

/** Rates from `from` (a UTC date) until the next entry's; an entry without `from` has no start. */
type GeminiRateCard = ReadonlyArray<GeminiReferenceRates & { from?: string }>;

/**
 * Standard paid-tier rates from https://aistudio.google.com/docs/pricing, checked 2026-11-29.
 * Keys are model families: Antigravity model IDs add a thinking level (`gemini-4-neon-high`).
 * Pro models whose rate depends on each request's prompt size (above 200K tokens) are left out:
 * a turn's summed usage cannot place its requests in a tier, so those runs stay unpriced.
 */
export const GEMINI_REFERENCE_PRICING: Readonly<Record<string, GeminiRateCard>> = {
  'gemini-4-neon': [{ input: 3, output: 15, cacheRead: 0.15 }],
  'gemini-4-carbon': [
    { input: 2, output: 10, cacheRead: 0.1 },
    { from: '2026-12-01', input: 4, output: 20, cacheRead: 0.2 },
  ],
  'gemini-4-argon': [
    { input: 2, output: 10, cacheRead: 0.1 },
    { from: '2026-12-01', input: 4, output: 20, cacheRead: 0.2 },
  ],
  'gemini-4-hydrogen': [{ input: 1.5, output: 7.5, cacheRead: 0.075 }],
  'gemini-3.8-flash': [
    { input: 0.75, output: 3.75, cacheRead: 0.075 },
    { from: '2027-01-01', input: 1.5, output: 7.5, cacheRead: 0.15 },
  ],
  'gemini-3.6-flash': [
    { input: 0.75, output: 3.75, cacheRead: 0.075 },
    { from: '2027-01-01', input: 1.5, output: 7.5, cacheRead: 0.15 },
  ],
  'gemini-3.5-flash-lite': [{ input: 0.3, output: 2.5, cacheRead: 0.03 }],
  'gemini-3.1-flash-lite': [{ input: 0.25, output: 1.5, cacheRead: 0.025 }],
  'gemini-3-flash': [{ input: 0.5, output: 3, cacheRead: 0.05 }],
  'gemini-2.5-flash': [{ input: 0.3, output: 2.5, cacheRead: 0.03 }],
  'gemini-2.5-flash-lite': [{ input: 0.1, output: 0.4, cacheRead: 0.01 }],
};

/** The family's rates in force at `at`; null for a model without a listed reference rate. */
const UNLISTED_VARIANT_SUFFIX = /^-(?:lite|mini|pro)(?:-|$)/;

export function geminiReferenceRates(model: string, at: string): GeminiReferenceRates | null {
  const family = Object.keys(GEMINI_REFERENCE_PRICING)
    .filter((key) => {
      if (model === key) return true;
      if (!model.startsWith(`${key}-`)) return false;
      return !UNLISTED_VARIANT_SUFFIX.test(model.slice(key.length));
    })
    .sort((a, b) => b.length - a.length)[0];
  const time = Date.parse(at);
  if (!family || !Number.isFinite(time)) return null;
  let rates: GeminiReferenceRates | null = null;
  for (const card of GEMINI_REFERENCE_PRICING[family])
    if (!card.from || Date.parse(`${card.from}T00:00:00Z`) <= time)
      rates = { input: card.input, output: card.output, cacheRead: card.cacheRead };
  return rates;
}

/**
 * API-equivalent cost of one turn's tokens, counted as Antigravity reports them: cached reads
 * outside input, thought tokens inside output. Null when the model has no reference rate, and
 * when the turn reports cache writes: `agy` has only ever reported zero, so whether writes sit
 * inside input or beside it is unverified and neither guess is billed.
 */
export function geminiReferenceCostUsd(
  model: string,
  tokens: NativeTurnTokens,
  at: string,
): number | null {
  const rates = geminiReferenceRates(model, at);
  if (!rates || (tokens.cachedWriteTokens ?? 0) > 0) return null;
  return (
    (tokens.inputTokens * rates.input +
      tokens.outputTokens * rates.output +
      (tokens.cachedReadTokens ?? 0) * rates.cacheRead) /
    1_000_000
  );
}

export function recordedSessionCost(usage: RunnerSessionUsage | undefined): number | null {
  return usage &&
    usage.source !== 'unavailable' &&
    !usage.error &&
    usage.costStatus !== 'unpriced' &&
    typeof usage.costUsd === 'number' &&
    Number.isFinite(usage.costUsd) &&
    usage.costUsd >= 0
    ? usage.costUsd
    : null;
}

export function verifiedSessionUsageLeaseIds(
  row: RunnerSessionUsage | undefined,
): readonly string[] {
  return row?.usageLeaseIdsVerified &&
    row.scope === 'run-delta' &&
    row.source !== 'unavailable' &&
    !row.error
    ? (row.usageLeaseIds ?? [])
    : [];
}

export function pendingSessionUsageLeaseIds(
  row: RunnerSessionUsage | undefined,
): readonly string[] {
  if (!row) return [];
  const verified = verifiedSessionUsageLeaseIds(row);
  return [
    ...new Set([
      ...(row.pendingUsageLeaseIds ?? []),
      ...(!verified.length ? (row.usageLeaseIds ?? []) : []),
    ]),
  ].filter((lease) => !verified.includes(lease));
}

export function sessionUsageIncludesPriorRun(row: RunnerSessionUsage | undefined): boolean {
  return Boolean(row?.includesPriorRunLifetime && row.scope !== 'run-delta');
}

/** Reconcile observations of one conversation without substituting another usage window. */
export function preferRunUsageReceipt(
  previous: RunnerSessionUsage,
  next: RunnerSessionUsage,
  preferredScope: 'run-delta' | 'session-total' = 'run-delta',
): RunnerSessionUsage {
  const measured = (usage: RunnerSessionUsage) => usage.source !== 'unavailable' && !usage.error;
  if (measured(previous) !== measured(next)) return measured(previous) ? previous : next;
  const previousScope = previous.scope ?? 'session-total';
  if (previousScope !== (next.scope ?? 'session-total'))
    return previousScope === preferredScope ? previous : next;
  const before = previous.totalTokens ?? -1;
  const after = next.totalTokens ?? -1;
  if (before >= 0 && after >= 0 && before !== after) return before > after ? previous : next;
  const repriced = (usage: RunnerSessionUsage) =>
    usage.pricingScope === 'remote-tmux-pi' && usage.source === 'runner-transcript' && !usage.error;
  const equivalentCapture =
    (before >= 0 && before === after) ||
    previous.measuredAt === next.measuredAt ||
    Boolean(
      previous.startedAt &&
      previous.completedAt &&
      previous.startedAt === next.startedAt &&
      previous.completedAt === next.completedAt,
    );
  if (equivalentCapture && repriced(previous) !== repriced(next))
    return repriced(previous) ? previous : next;
  if (before < 0 || after < 0 || before === after) {
    const pricedBefore = recordedSessionCost(previous) !== null;
    const pricedAfter = recordedSessionCost(next) !== null;
    if (pricedBefore !== pricedAfter) return pricedBefore ? previous : next;
  }
  if (before !== after) return before > after ? previous : next;
  return previous.measuredAt >= next.measuredAt ? previous : next;
}

/** Failed captures can recover only through their recorded window or sole review context. */
export function matchesFailedReviewUsageWindow(
  recorded: RunnerSessionUsage,
  recovered: RunnerSessionUsage,
  contextKey: string,
): boolean {
  if (
    (recorded.runId && recovered.runId && recorded.runId !== recovered.runId) ||
    (recorded.scope === 'run-delta' && recovered.scope !== 'run-delta') ||
    (recorded.startedAt && recorded.startedAt !== recovered.startedAt) ||
    (recorded.completedAt && recorded.completedAt !== recovered.completedAt)
  )
    return false;
  const leases = new Set(recorded.usageLeaseIds);
  const recoveredLeases = new Set(recovered.usageLeaseIds);
  if (leases.size)
    return (
      leases.size === recoveredLeases.size && [...leases].every((id) => recoveredLeases.has(id))
    );
  if (recorded.startedAt && recorded.completedAt) return true;
  return (
    recoveredLeases.size <= 1 &&
    recovered.contextIds?.length === 1 &&
    recovered.contextIds[0] === contextKey
  );
}
