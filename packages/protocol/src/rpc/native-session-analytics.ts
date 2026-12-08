/**
 * Token/usage and cumulative session analytics RPC wire contracts.
 * Kept in a dedicated module so `rpc/native-session.ts` stays focused and bounded.
 */
import type { SessionModelUsage } from '../contracts/runs/session-usage.js';

/**
 * Token counts a runner reported for one turn, with ACP `Usage` field names. Antigravity counts
 * cached reads outside `inputTokens` and thought tokens inside `outputTokens`; each runner's
 * accounting provider owns those semantics.
 */
export interface NativeTurnTokens {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** A reported token count, or undefined unless input, output and total are all counts. */
export function nativeTurnTokens(value: unknown): NativeTurnTokens | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const report: Partial<Record<keyof NativeTurnTokens, unknown>> = value;
  const inputTokens = tokenCount(report.inputTokens);
  const outputTokens = tokenCount(report.outputTokens);
  const totalTokens = tokenCount(report.totalTokens);
  if (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined)
    return undefined;
  const tokens: NativeTurnTokens = { inputTokens, outputTokens, totalTokens };
  for (const key of ['cachedReadTokens', 'cachedWriteTokens', 'thoughtTokens'] as const) {
    const count = tokenCount(report[key]);
    if (count !== undefined) tokens[key] = count;
  }
  return tokens;
}

/** Usage a runner reported during a turn. Absent fields were not reported. */
export interface NativeTurnUsage {
  tokens?: NativeTurnTokens;
  /** The last context-window reading (ACP `usage_update`). */
  context?: { used: number; size: number };
  /** The last cumulative session cost the runner reported (ACP `usage_update.cost`). */
  cost?: { amount: number; currency: string };
  /** Flat per-turn telemetry fields reported by streaming runners (`turn.usage`). */
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  tokensPerSecond?: number;
  elapsedMs?: number;
  local?: boolean;
  /** Per-model token and USD cost breakdown reported for this turn. */
  modelUsage?: Record<string, SessionModelUsage>;
}

/** One bounded subagent tool invocation tracked for live session analytics. */
export interface NativeSessionSubagentMetric {
  id: string;
  label: string;
  status: 'running' | 'completed' | 'failed';
  startedAt?: string;
  elapsedMs?: number;
  tokens?: number;
  costUsd?: number;
  /** Optional subagent model identifier when supplied by tool input or output. */
  model?: string;
  /** Optional bounded task/prompt description preview for live inspection. */
  description?: string;
}

/** Latest compaction folded into `NativeSessionAnalyticsAccumulator`. */
export interface NativeSessionLatestCompaction {
  at?: string;
  trigger?: 'auto' | 'manual';
  boundaryId?: string;
  preTokens?: number;
  postTokens?: number;
}

/**
 * Lightweight cumulative session analytics pinned on `NativeConversationJournal` so live totals
 * survive 400-row projection eviction. Older hosts omit this; clients gracefully fall back to
 * folding retained events.
 */
export interface NativeSessionAnalyticsAccumulator {
  /** Session identity used to guard against stale cross-session snapshots. */
  sessionId?: string;
  /** ISO timestamp of the latest folded usage event (used for date-aware reference pricing). */
  lastUsageAt?: string;
  /** Highest event sequence already folded into this accumulator. */
  lastSequence: number;
  /** Count of usage-bearing LLM steps/turns folded into this accumulator. */
  turnsWithUsage: number;
  /** Lifetime count of `turn.completed` events, regardless of usage reporting. */
  totalTurns?: number;
  /** Lifetime count of `command.submitted` user messages. */
  totalUserMessages?: number;
  /** Lifetime count of turns that produced assistant text or `turn.completed`. */
  totalAssistantMessages?: number;
  /** Lifetime count of `context.compacted` events folded into this accumulator. */
  compactionCount?: number;
  /** Cumulative tokens reclaimed across folded `context.compacted` events. */
  compactionTokensReclaimed?: number;
  /** Latest folded `context.compacted` event metadata. */
  latestCompaction?: NativeSessionLatestCompaction;
  /** Bounded recent compaction boundary IDs already folded (for deduping with `session.contextCompactions`). */
  compactionBoundaryIds?: string[];
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  /** Runner-reported session cost in USD (summed per-turn or latest cumulative ACP reading). */
  reportedCostUsd?: number;
  reportedCostMode?: 'cumulative' | 'summed';
  /** True when usage events mark the model as local/free (`$0.00 local`). */
  localFree?: boolean;
  subagentCount: number;
  /** Bounded list of the most recent subagent invocations (at most 24). */
  subagents?: NativeSessionSubagentMetric[];
  lastTokensPerSecond?: number;
  /** Bounded recent turn keys that already recorded `turn.usage`, preventing `turn.completed` double-count. */
  usageTurnKeys?: string[];
  /** Bounded recent turn keys that already incremented `totalAssistantMessages` via `text.delta`. */
  assistantTurnKeys?: string[];
  /** True when the current unkeyed turn has already produced `text.delta`. */
  activeTurnHasAssistantText?: boolean;
}
