import type {
  NativeSessionAnalyticsAccumulator,
  NativeSessionEvent,
  NativeSessionSubagentMetric,
  NativeSessionTool,
  NativeTurnUsage,
} from '../rpc/native-session.js';

import {
  applyTurnCompletedCounters,
  foldCompactionEvent,
  recordAssistantTurn,
  turnKeyForEvent,
} from './session-analytics-lifetime.js';

export const NATIVE_ANALYTICS_MAX_SUBAGENTS = 24;
const NATIVE_ANALYTICS_MAX_TURN_KEYS = 32;
const SUBAGENT_LABEL_MAX_CHARS = 64;
const SUBAGENT_DESCRIPTION_MAX_CHARS = 160;

const SUBAGENT_EXACT_NAMES = new Set([
  'agent',
  'task',
  'subagent',
  'sub_agent',
  'sub-agent',
  'invoke_subagent',
  'spawn_agent',
  'dispatch_agent',
  'run_subagent',
]);

export function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function finitePositive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function truncateText(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

function truncateLabel(text: string): string {
  return truncateText(text, SUBAGENT_LABEL_MAX_CHARS);
}

/** True when a normalized tool event represents a subagent invocation across runners. */
export function isSubagentToolCall(tool: NativeSessionTool | undefined): boolean {
  const raw = tool?.name?.trim().toLowerCase();
  if (!raw) return false;
  if (SUBAGENT_EXACT_NAMES.has(raw)) return true;
  return raw.includes('subagent') || raw.includes('sub_agent') || raw.includes('sub-agent');
}

function extractSubagentLabel(tool: NativeSessionTool | undefined): string {
  const input = asRecord(tool?.input);
  const candidate =
    nonEmptyString(tool?.title) ??
    nonEmptyString(input?.role) ??
    nonEmptyString(input?.Role) ??
    nonEmptyString(input?.name) ??
    nonEmptyString(input?.description) ??
    nonEmptyString(input?.subagent_type) ??
    nonEmptyString(input?.TypeName) ??
    nonEmptyString(input?.prompt) ??
    nonEmptyString(input?.Prompt) ??
    nonEmptyString(tool?.name) ??
    'Subagent';
  return truncateLabel(candidate);
}

function extractSubagentModel(event: NativeSessionEvent): string | undefined {
  const input = asRecord(event.tool?.input);
  const output = asRecord(event.tool?.output);
  const raw =
    nonEmptyString(output?.model) ?? nonEmptyString(input?.model) ?? nonEmptyString(input?.Model);
  if (!raw || raw.toLowerCase() === 'inherit') return undefined;
  return truncateLabel(raw);
}

function extractSubagentDescription(
  tool: NativeSessionTool | undefined,
  label: string,
): string | undefined {
  const input = asRecord(tool?.input);
  const raw =
    nonEmptyString(input?.description) ??
    nonEmptyString(input?.prompt) ??
    nonEmptyString(input?.Prompt);
  if (!raw) return undefined;
  const bounded = truncateText(raw, SUBAGENT_DESCRIPTION_MAX_CHARS);
  return bounded === label ? undefined : bounded;
}

function extractSubagentUsage(
  event: NativeSessionEvent,
): { tokens?: number; costUsd?: number } | undefined {
  const sources = [asRecord(event.tool?.output), asRecord(event.data)];
  for (const src of sources) {
    if (!src) continue;
    const usage = asRecord(src.usage) ?? src;
    const explicitTotal = finiteNonNegative(usage.totalTokens ?? usage.total_tokens);
    const input = finiteNonNegative(usage.inputTokens ?? usage.input_tokens);
    const output = finiteNonNegative(usage.outputTokens ?? usage.output_tokens);
    const cacheRead = finiteNonNegative(usage.cacheReadTokens ?? usage.cache_read_input_tokens);
    const cacheWrite = finiteNonNegative(
      usage.cacheWriteTokens ?? usage.cache_creation_input_tokens,
    );
    const tokens =
      explicitTotal ??
      (input !== undefined || output !== undefined
        ? (input ?? 0) + (output ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
        : undefined);
    const costUsd = finiteNonNegative(
      usage.costUsd ?? usage.cost_usd ?? usage.totalCostUsd ?? usage.total_cost_usd,
    );
    if (tokens !== undefined || costUsd !== undefined) {
      return {
        ...(tokens !== undefined ? { tokens } : {}),
        ...(costUsd !== undefined ? { costUsd } : {}),
      };
    }
  }
  return undefined;
}

function computeElapsedMs(
  startedAt: string | undefined,
  endedAt: string | undefined,
  explicitMs: number | undefined,
): number | undefined {
  const direct = finiteNonNegative(explicitMs);
  if (direct !== undefined) return Math.round(direct);
  if (!startedAt || !endedAt) return undefined;
  const start = Date.parse(startedAt);
  const end = Date.parse(endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  return Math.round(end - start);
}

/** Create a zeroed analytics accumulator. */
export function createEmptySessionAnalyticsAccumulator(): NativeSessionAnalyticsAccumulator {
  return {
    lastSequence: 0,
    turnsWithUsage: 0,
    totalTurns: 0,
    totalUserMessages: 0,
    totalAssistantMessages: 0,
    compactionCount: 0,
    compactionTokensReclaimed: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    subagentCount: 0,
  };
}

/** True when an accumulator holds any meaningful analytics data worth persisting or showing. */
export function hasNativeSessionAnalyticsAccumulatorData(
  acc: NativeSessionAnalyticsAccumulator | undefined,
): boolean {
  if (!acc) return false;
  return (
    acc.turnsWithUsage > 0 ||
    (acc.totalTurns ?? 0) > 0 ||
    (acc.totalUserMessages ?? 0) > 0 ||
    (acc.totalAssistantMessages ?? 0) > 0 ||
    (acc.compactionCount ?? 0) > 0 ||
    acc.totalTokens > 0 ||
    acc.reportedCostUsd !== undefined ||
    acc.localFree === true ||
    acc.subagentCount > 0 ||
    acc.lastTokensPerSecond !== undefined
  );
}

function parseTurnUsageValues(usage: NativeTurnUsage) {
  const input = finiteNonNegative(usage.inputTokens ?? usage.tokens?.inputTokens) ?? 0;
  const output = finiteNonNegative(usage.outputTokens ?? usage.tokens?.outputTokens) ?? 0;
  const cacheRead = finiteNonNegative(usage.cacheReadTokens ?? usage.tokens?.cachedReadTokens) ?? 0;
  const cacheWrite =
    finiteNonNegative(usage.cacheWriteTokens ?? usage.tokens?.cachedWriteTokens) ?? 0;
  const reasoning = finiteNonNegative(usage.reasoningTokens ?? usage.tokens?.thoughtTokens) ?? 0;
  const explicitTotal = finiteNonNegative(usage.tokens?.totalTokens);
  const total = explicitTotal ?? input + Math.max(output, reasoning) + cacheRead + cacheWrite;
  const acpUsdCost =
    usage.cost?.currency?.trim().toUpperCase() === 'USD'
      ? finiteNonNegative(usage.cost.amount)
      : undefined;
  const perTurnCostUsd = finiteNonNegative(usage.costUsd);
  const tps = finitePositive(usage.tokensPerSecond);
  const hasAny =
    total > 0 ||
    explicitTotal !== undefined ||
    acpUsdCost !== undefined ||
    perTurnCostUsd !== undefined ||
    usage.local !== undefined;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    reasoning,
    total,
    acpUsdCost,
    perTurnCostUsd,
    tps,
    hasAny,
  };
}

function foldUsageEvent(
  base: NativeSessionAnalyticsAccumulator,
  event: NativeSessionEvent,
): NativeSessionAnalyticsAccumulator {
  const usage = event.usage;
  if (!usage) {
    const advanced = { ...base, lastSequence: event.sequence };
    if (event.type !== 'turn.completed') return advanced;
    return settleRunningSubagents(applyTurnCompletedCounters(advanced, event), event);
  }
  const parsed = parseTurnUsageValues(usage);
  const turnKey = turnKeyForEvent(event);
  const alreadyRecorded =
    event.type === 'turn.completed' &&
    Boolean(turnKey) &&
    Boolean(base.usageTurnKeys?.includes(turnKey!));

  const next: NativeSessionAnalyticsAccumulator = {
    ...base,
    sessionId: event.sessionId || base.sessionId,
    lastSequence: event.sequence,
    ...(event.at ? { lastUsageAt: event.at } : {}),
  };
  if (parsed.tps !== undefined) next.lastTokensPerSecond = parsed.tps;
  if (usage.local === true) next.localFree = true;
  else if (usage.local === false) next.localFree = false;

  if (parsed.acpUsdCost !== undefined) {
    // ACP `usage_update.cost` is cumulative for the session — replace, never sum.
    next.reportedCostUsd = parsed.acpUsdCost;
    next.reportedCostMode = 'cumulative';
  }

  if (!alreadyRecorded && parsed.hasAny) {
    next.turnsWithUsage += 1;
    next.inputTokens += parsed.input;
    next.outputTokens += parsed.output;
    next.cacheReadTokens += parsed.cacheRead;
    next.cacheWriteTokens += parsed.cacheWrite;
    next.reasoningTokens += parsed.reasoning;
    next.totalTokens += parsed.total;
    if (
      parsed.acpUsdCost === undefined &&
      parsed.perTurnCostUsd !== undefined &&
      next.reportedCostMode !== 'cumulative'
    ) {
      next.reportedCostUsd = (next.reportedCostUsd ?? 0) + parsed.perTurnCostUsd;
      next.reportedCostMode = 'summed';
    }
  }

  if (event.type === 'turn.usage' && turnKey && parsed.hasAny) {
    const existing = base.usageTurnKeys ?? [];
    const updated = existing.includes(turnKey) ? existing : [...existing, turnKey];
    next.usageTurnKeys = updated.slice(-NATIVE_ANALYTICS_MAX_TURN_KEYS);
  }
  if (event.type !== 'turn.completed') return next;
  return settleRunningSubagents(applyTurnCompletedCounters(next, event), event);
}

function settleRunningSubagents(
  base: NativeSessionAnalyticsAccumulator,
  event: NativeSessionEvent,
): NativeSessionAnalyticsAccumulator {
  const list = base.subagents;
  if (!list?.some((item) => item.status === 'running')) return base;
  const terminalStatus: NativeSessionSubagentMetric['status'] =
    event.status === 'failed' || event.status === 'interrupted' ? 'failed' : 'completed';
  const genPrefix = event.generation ? `${event.generation}:` : '';
  const settled = list.map((item) => {
    if (item.status !== 'running') return item;
    if (genPrefix && item.id.includes(':') && !item.id.startsWith(genPrefix)) return item;
    const elapsedMs = computeElapsedMs(item.startedAt, event.at, item.elapsedMs);
    return {
      ...item,
      status: terminalStatus,
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    };
  });
  return { ...base, subagents: settled };
}

function upsertSubagent(
  base: NativeSessionAnalyticsAccumulator,
  event: NativeSessionEvent,
  entry: NativeSessionSubagentMetric,
  existingIdx: number,
  list: NativeSessionSubagentMetric[],
): NativeSessionAnalyticsAccumulator {
  const subagentCount = existingIdx >= 0 ? base.subagentCount : base.subagentCount + 1;
  if (existingIdx >= 0) list[existingIdx] = entry;
  else list.push(entry);
  return {
    ...base,
    sessionId: event.sessionId || base.sessionId,
    lastSequence: event.sequence,
    subagentCount,
    subagents: list.slice(-NATIVE_ANALYTICS_MAX_SUBAGENTS),
  };
}

function foldSubagentStarted(
  base: NativeSessionAnalyticsAccumulator,
  event: NativeSessionEvent,
  id: string,
  existingIdx: number,
  list: NativeSessionSubagentMetric[],
): NativeSessionAnalyticsAccumulator {
  if (!isSubagentToolCall(event.tool)) return { ...base, lastSequence: event.sequence };
  const existing = existingIdx >= 0 ? list[existingIdx]! : undefined;
  const label = extractSubagentLabel(event.tool);
  const model = extractSubagentModel(event) ?? existing?.model;
  const description = extractSubagentDescription(event.tool, label) ?? existing?.description;
  const started: NativeSessionSubagentMetric = {
    ...(existing ?? {}),
    id,
    label,
    status: 'running',
    ...(event.at ? { startedAt: event.at } : {}),
    ...(model ? { model } : {}),
    ...(description ? { description } : {}),
  };
  return upsertSubagent(base, event, started, existingIdx, list);
}

function foldSubagentCompleted(
  base: NativeSessionAnalyticsAccumulator,
  event: NativeSessionEvent,
  id: string,
  existingIdx: number,
  list: NativeSessionSubagentMetric[],
): NativeSessionAnalyticsAccumulator {
  const matchedExisting = existingIdx >= 0 ? list[existingIdx] : undefined;
  if (!matchedExisting && !isSubagentToolCall(event.tool)) {
    return { ...base, lastSequence: event.sequence };
  }
  const toolStatus = event.tool?.status?.toLowerCase();
  const status: NativeSessionSubagentMetric['status'] =
    toolStatus === 'failed' || toolStatus === 'error' || event.status === 'failed'
      ? 'failed'
      : 'completed';
  const elapsedMs = computeElapsedMs(matchedExisting?.startedAt, event.at, event.durationMs);
  const childUsage = extractSubagentUsage(event);
  const label = matchedExisting?.label ?? extractSubagentLabel(event.tool);
  const model = extractSubagentModel(event) ?? matchedExisting?.model;
  const description = matchedExisting?.description ?? extractSubagentDescription(event.tool, label);
  const updated: NativeSessionSubagentMetric = {
    id,
    label,
    status,
    ...(matchedExisting?.startedAt ? { startedAt: matchedExisting.startedAt } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    ...(childUsage?.tokens !== undefined ? { tokens: childUsage.tokens } : {}),
    ...(childUsage?.costUsd !== undefined ? { costUsd: childUsage.costUsd } : {}),
    ...(model ? { model } : {}),
    ...(description ? { description } : {}),
  };
  return upsertSubagent(base, event, updated, existingIdx, list);
}

function foldSubagentEvent(
  base: NativeSessionAnalyticsAccumulator,
  event: NativeSessionEvent,
): NativeSessionAnalyticsAccumulator {
  const rawId = event.nativeId?.trim() || `seq-${event.sequence}`;
  const id = event.generation ? `${event.generation}:${rawId}` : rawId;
  const list = [...(base.subagents ?? [])];
  const existingIdx = list.findIndex((item) => item.id === id);
  if (event.type === 'tool.started') {
    return foldSubagentStarted(base, event, id, existingIdx, list);
  }
  return foldSubagentCompleted(base, event, id, existingIdx, list);
}

/** Fold one committed native session event into an accumulator without double-counting sequences. */
export function foldNativeSessionAnalyticsEvent(
  accumulator: NativeSessionAnalyticsAccumulator | undefined,
  event: NativeSessionEvent,
): NativeSessionAnalyticsAccumulator {
  const base = accumulator ?? createEmptySessionAnalyticsAccumulator();
  if (event.sequence <= base.lastSequence) return base;
  if (event.type === 'command.submitted') {
    return {
      ...base,
      sessionId: event.sessionId || base.sessionId,
      lastSequence: event.sequence,
      totalUserMessages: (base.totalUserMessages ?? 0) + 1,
    };
  }
  if (event.type === 'text.delta' && event.text) {
    return {
      ...base,
      sessionId: event.sessionId || base.sessionId,
      lastSequence: event.sequence,
      ...recordAssistantTurn(base, event, false),
    };
  }
  if (event.type === 'context.compacted') {
    return foldCompactionEvent(base, event);
  }
  if (event.type === 'turn.usage' || event.type === 'turn.completed') {
    return foldUsageEvent(base, event);
  }
  if (event.type === 'tool.started' || event.type === 'tool.completed') {
    return foldSubagentEvent(base, event);
  }
  return { ...base, lastSequence: event.sequence };
}

/** Fold an ordered slice of events onto an optional seed accumulator. */
export function accumulateNativeSessionAnalytics(
  events: readonly NativeSessionEvent[],
  seed?: NativeSessionAnalyticsAccumulator,
): NativeSessionAnalyticsAccumulator {
  let acc = seed ?? createEmptySessionAnalyticsAccumulator();
  for (const event of events) {
    acc = foldNativeSessionAnalyticsEvent(acc, event);
  }
  return acc;
}
