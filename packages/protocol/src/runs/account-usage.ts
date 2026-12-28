/** Which subscription account paid for which part of one session's cumulative usage. */

/** Cumulative counters of a session. `costUsd` is null while unpriced. */
export interface AccountUsageCounters {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number | null;
}

/** One account's stretch, up to the cumulative counters at its end. */
export interface AccountUsageSegment {
  /** Null when no account can be named for this stretch. */
  accountRef: string | null;
  through: AccountUsageCounters;
}

const COUNTERS = [
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'reasoningTokens',
  'totalTokens',
] as const;

const ZERO: AccountUsageCounters = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
  costUsd: 0,
};

function push(segments: AccountUsageSegment[], next: AccountUsageSegment): void {
  const last = segments.at(-1);
  if (last?.accountRef === next.accountRef) last.through = next.through;
  else segments.push(next);
}

/**
 * Record a cumulative reading taken while `accountRef` holds the session. The growth since the
 * previous reading belongs to that account only when it held the session at both ends; growth
 * across a change is nobody's. `fromStart`: the session is known to have begun on this account.
 */
export function extendAccountUsage(
  segments: readonly AccountUsageSegment[] | undefined,
  accountRef: string | null,
  reading: AccountUsageCounters,
  fromStart: boolean,
): AccountUsageSegment[] {
  const next = (segments ?? []).map((segment) => ({ ...segment }));
  const last = next.at(-1);
  // A re-read or partial reading never takes back what an account already spent.
  if (last && reading.totalTokens < last.through.totalTokens) return next;
  const before = last?.through ?? ZERO;
  const held = last ? last.accountRef === accountRef : fromStart;
  if (!held && reading.totalTokens > before.totalTokens)
    push(next, { accountRef: null, through: reading });
  push(next, { accountRef, through: reading });
  return next;
}

export interface AccountUsagePart {
  accountRef: string | null;
  usage: AccountUsageCounters;
}

/**
 * Split a session's final usage over its segments; the parts always add up to `total`. What no
 * segment covers, or cannot be reconciled with the total, is unattributed.
 */
export function splitUsageByAccount(
  total: AccountUsageCounters,
  segments: readonly AccountUsageSegment[] | undefined,
): AccountUsagePart[] {
  const unattributed = [{ accountRef: null, usage: total }];
  if (!segments?.length) return unattributed;
  const refs = new Set(segments.map((segment) => segment.accountRef));
  if (refs.size === 1) return [{ accountRef: segments[0]!.accountRef, usage: total }];
  const parts = new Map<string | null, AccountUsageCounters>();
  const add = (accountRef: string | null, from: AccountUsageCounters, to: AccountUsageCounters) => {
    const sum = { ...(parts.get(accountRef) ?? ZERO) };
    for (const key of COUNTERS) sum[key] += to[key] - from[key];
    sum.costUsd =
      sum.costUsd === null || to.costUsd === null || from.costUsd === null
        ? null
        : sum.costUsd + to.costUsd - from.costUsd;
    parts.set(accountRef, sum);
  };
  let from = ZERO;
  for (const { accountRef, through } of segments) {
    add(accountRef, from, through);
    from = through;
  }
  add(null, from, total);
  const values = [...parts.values()];
  const reconciled =
    values.every(
      (part) => COUNTERS.every((key) => part[key] >= 0) && (part.costUsd ?? 0) >= -1e-9,
    ) &&
    (total.costUsd === null || values.every((part) => part.costUsd !== null));
  if (!reconciled) return unattributed;
  return [...parts]
    .filter(([, usage]) => usage.totalTokens > 0 || (usage.costUsd ?? 0) > 1e-9)
    .map(([accountRef, usage]) => ({
      accountRef,
      usage: { ...usage, costUsd: total.costUsd === null ? null : usage.costUsd },
    }));
}
