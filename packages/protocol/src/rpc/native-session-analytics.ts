/**
 * Token/usage and cumulative session analytics RPC wire contracts.
 * Kept in a dedicated module so `rpc/native-session.ts` stays focused and bounded.
 */
import type { SessionModelUsage } from '../contracts/runs/session-usage.js';

/** Earliest user/task prompt that started a native session, pinned across projection eviction. */
export interface NativeSessionOpeningPrompt {
  commandId: string;
  sequence: number;
  text: string;
  at?: string;
  truncated?: boolean;
}

/** Bounded optional instruction metadata (launch instructions and/or detected workspace files). */
export interface NativeSessionInstructions {
  /** Text Farmslot itself added at launch, never the runner's own base prompt. */
  systemPrompt?: string;
  /** Relative instruction filenames detected at the session cwd root (e.g. `AGENTS.md`, `CLAUDE.md`). */
  sources?: string[];
  /** Workspace file behind each source that is a symlink: workspace reads refuse links. */
  sourceTargets?: Record<string, string>;
  truncated?: boolean;
}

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
  /** True when `costUsd` was quoted from a local price table, not charged by the provider. */
  costEstimated?: boolean;
  tokensPerSecond?: number;
  elapsedMs?: number;
  local?: boolean;
  /** Per-model token and USD cost breakdown reported for this turn. */
  modelUsage?: Record<string, SessionModelUsage>;
}

/** Token and cost usage reported for one subagent invocation. */
export interface NativeSessionSubagentUsage {
  tokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
  /** True when `costUsd` was estimated from reference rates rather than provider-reported. */
  costEstimated?: boolean;
  /** Provider timestamp of the latest usage record (distinct from host poll time). */
  usageObservedAt?: string;
  /** True when the runner's parent session totals already include this child's usage. */
  usageIncludedInParent?: boolean;
}

/** Normalized subagent lifecycle payload carried on `subagent.*` session events. */
export interface NativeSessionSubagentEvent {
  /** Stable subagent identifier (child session ID or spawning tool call ID). */
  id: string;
  /** Optional child conversation/session ID when distinct from the spawning tool call ID. */
  childSessionId?: string;
  /** Optional spawning tool call ID for correlating `tool.started` / `tool.completed` events. */
  spawnToolCallId?: string;
  /** Concise human-readable subagent title or role. */
  label?: string;
  /** Optional agent type / profile (e.g. `self`, `research`, `Explore`). */
  agentType?: string;
  /** Explicit model identifier or `'inherit'` (resolved against the parent session's active model). */
  model?: string;
  /** True when the subagent inherited its model from the parent session. */
  modelInherited?: boolean;
  /** Bounded task/prompt preview for live inspection. */
  description?: string;
  /** Short normalized live phase label (e.g. `Reading file`, `Editing file`, `Generating`). */
  currentActivity?: string;
  /** True when the subagent runs asynchronously beyond its spawning tool call. */
  async?: boolean;
  /** True for management/progress updates that must not create a new child if none is tracked. */
  updateOnly?: boolean;
  /** Optional child transcript file path on the execution host for server-side usage rollup. */
  transcriptPath?: string;
  /** Optional elapsed duration in ms. */
  elapsedMs?: number;
  /** Cumulative child usage snapshot (replaces prior snapshot for this child; never double-counted). */
  usage?: NativeSessionSubagentUsage;
}

/** One bounded subagent invocation tracked for live session analytics. */
export interface NativeSessionSubagentMetric {
  id: string;
  /** Optional child conversation/session ID when distinct from `id` or spawn tool call ID. */
  childSessionId?: string;
  /** Optional spawning tool call ID for correlation across `tool.*` and `subagent.*` events. */
  spawnToolCallId?: string;
  label: string;
  /** Optional agent type / profile (e.g. `self`, `research`, `Explore`). */
  agentType?: string;
  status: 'running' | 'completed' | 'failed';
  startedAt?: string;
  completedAt?: string;
  elapsedMs?: number;
  /** Short normalized live phase label (e.g. `Reading file`, `Editing file`, `Generating`). */
  currentActivity?: string;
  /** True when this subagent runs asynchronously beyond its spawning tool call. */
  async?: boolean;
  tokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
  /** True when `costUsd` was estimated from reference rates rather than provider-reported. */
  costEstimated?: boolean;
  /** True when the parent session's reported/estimated usage already includes this child. */
  usageIncludedInParent?: boolean;
  /** Resolved subagent model identifier. */
  model?: string;
  /** True when `model` was inherited from the parent session's active model. */
  modelInherited?: boolean;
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

/** Compact snapshot retained if a subagent is evicted past the 24-row cap. */
export interface NativeSessionEvictedSubagentSnapshot {
  id: string;
  status?: 'running' | 'completed' | 'failed';
  childSessionId?: string;
  spawnToolCallId?: string;
  label?: string;
  agentType?: string;
  model?: string;
  modelInherited?: boolean;
  startedAt?: string;
  async?: boolean;
  tokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
  costEstimated?: boolean;
  usageIncludedInParent?: boolean;
}

/** Cumulative usage preserved from subagent rows evicted past the 24-row display cap. */
export interface NativeSessionEvictedSubagentTotals {
  tokens: number;
  hasTokens?: boolean;
  costUsd: number;
  hasCost?: boolean;
  unincludedInputTokens: number;
  unincludedOutputTokens: number;
  unincludedCacheReadTokens: number;
  unincludedCacheWriteTokens: number;
  unincludedReasoningTokens: number;
  unincludedTotalTokens: number;
  unincludedReportedCostUsd: number;
  hasUnincludedReportedCost?: boolean;
  unincludedEstimatedCostUsd: number;
  hasUnincludedEstimatedCost?: boolean;
  unincludedUnpricedCount?: number;
  /** Compact snapshots of evicted running children so later cumulative updates replace cleanly. */
  evictedActiveSnapshots?: Record<string, NativeSessionEvictedSubagentSnapshot>;
}

/**
 * Lightweight cumulative session analytics pinned on `NativeConversationJournal` so live totals
 * survive 400-row projection eviction. Older hosts omit this; clients gracefully fall back to
 * folding retained events.
 */
export interface NativeSessionAnalyticsAccumulator {
  /** Session identity used to guard against stale cross-session snapshots. */
  sessionId?: string;
  /** Latest active parent session model observed from session/turn metadata. */
  activeModel?: string;
  /** ISO timestamp of the latest folded usage event (used for date-aware reference pricing). */
  lastUsageAt?: string;
  /** Absolute cursor of the latest occupancy sample, so long turns need no linear scan. */
  lastContextSequence?: number;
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
  /** Lifetime count of `tool.started` events. Absent when counting began part way through. */
  totalToolCalls?: number;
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
  /** Dated per-turn estimates are usable only when they cover every token-bearing event. */
  turnReferenceUsd?: number;
  turnReferenceTokens?: number;
  /** Runner-reported session cost in USD (summed per-turn or latest cumulative ACP reading). */
  reportedCostUsd?: number;
  reportedCostMode?: 'cumulative' | 'summed';
  /** True once any per-turn cost in `reportedCostUsd` was only quoted. */
  reportedCostEstimated?: boolean;
  /** True when usage events mark the model as local/free (`$0.00 local`). */
  localFree?: boolean;
  subagentCount: number;
  /** Bounded list of the most recent subagent invocations (at most 24). */
  subagents?: NativeSessionSubagentMetric[];
  /** Cumulative token and USD cost usage from subagents evicted past the 24-row cap. */
  evictedSubagentTotals?: NativeSessionEvictedSubagentTotals;
  lastTokensPerSecond?: number;
  /** Bounded recent turn keys that already recorded `turn.usage`, preventing `turn.completed` double-count. */
  usageTurnKeys?: string[];
  /** Bounded recent turn keys that already recorded per-turn `costUsd` via `turn.usage`. */
  costedTurnKeys?: string[];
  /** Bounded recent turn keys that already incremented `totalAssistantMessages` via `text.delta`. */
  assistantTurnKeys?: string[];
  /** True when the current unkeyed turn has already produced `text.delta`. */
  activeTurnHasAssistantText?: boolean;
}
