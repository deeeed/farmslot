import type {
  NativeSessionAnalyticsAccumulator,
  NativeSessionEvent,
  NativeTurnUsage,
} from '../rpc/native-session.js';

import {
  applyTurnCompletedCounters,
  foldCompactionEvent,
  recordAssistantTurn,
  turnKeyForEvent,
} from './session-analytics-lifetime.js';
import { estimateNativeSessionCostUsd } from './session-analytics-pricing.js';
import {
  foldSubagentLifecycleEvent,
  foldSubagentToolEvent,
  inferSubagentActivityFromTool,
  isSubagentToolCall,
  NATIVE_ANALYTICS_MAX_SUBAGENTS,
  settleRunningSubagents,
} from './session-analytics-subagents.js';

export { inferSubagentActivityFromTool, isSubagentToolCall, NATIVE_ANALYTICS_MAX_SUBAGENTS };

const NATIVE_ANALYTICS_MAX_TURN_KEYS = 32;

export function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function finitePositive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractActiveModelFromEvent(event: NativeSessionEvent): string | undefined {
  const fromData = nonEmptyString(event.data?.model);
  if (fromData) return fromData;
  const modelUsage = event.usage?.modelUsage;
  if (modelUsage && typeof modelUsage === 'object') {
    const keys = Object.keys(modelUsage).filter((key) => key.trim().length > 0);
    if (keys.length === 1) return keys[0]!.trim();
  }
  return undefined;
}

/** Create a zeroed analytics accumulator. */
export function createEmptySessionAnalyticsAccumulator(): NativeSessionAnalyticsAccumulator {
  return {
    lastSequence: 0,
    turnsWithUsage: 0,
    totalTurns: 0,
    totalUserMessages: 0,
    totalAssistantMessages: 0,
    totalToolCalls: 0,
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
    acc.lastTokensPerSecond !== undefined ||
    Boolean(acc.activeModel)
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
    explicitTotal,
    acpUsdCost,
    perTurnCostUsd,
    tps,
    hasAny,
  };
}

function applyParsedUsage(
  next: NativeSessionAnalyticsAccumulator,
  parsed: ReturnType<typeof parseTurnUsageValues>,
  usage: NativeTurnUsage,
  alreadyRecorded: boolean,
  costAlreadyRecorded: boolean,
): void {
  if (parsed.tps !== undefined) next.lastTokensPerSecond = parsed.tps;
  if (usage.local === true) next.localFree = true;
  else if (usage.local === false) next.localFree = false;
  if (parsed.acpUsdCost !== undefined && parsed.perTurnCostUsd === undefined) {
    // ACP `usage_update.cost` is cumulative for the session — replace, never sum.
    next.reportedCostUsd = parsed.acpUsdCost;
    next.reportedCostMode = 'cumulative';
    delete next.reportedCostEstimated;
  }
  if (!alreadyRecorded && parsed.hasAny) {
    next.turnsWithUsage += 1;
    next.inputTokens += parsed.input;
    next.outputTokens += parsed.output;
    next.cacheReadTokens += parsed.cacheRead;
    next.cacheWriteTokens += parsed.cacheWrite;
    next.reasoningTokens += parsed.reasoning;
    next.totalTokens += parsed.total;
  }
  if (
    !costAlreadyRecorded &&
    parsed.perTurnCostUsd !== undefined &&
    next.reportedCostMode !== 'cumulative'
  ) {
    next.reportedCostUsd = (next.reportedCostUsd ?? 0) + parsed.perTurnCostUsd;
    next.reportedCostMode = 'summed';
    if (usage.costEstimated) next.reportedCostEstimated = true;
  }
}

function turnReferenceCost(
  event: NativeSessionEvent,
  parsed: ReturnType<typeof parseTurnUsageValues>,
  activeModel: string | undefined,
) {
  const models = Object.entries(event.usage?.modelUsage ?? {});
  if (!models.length) {
    const model = nonEmptyString(event.data?.model) ?? activeModel;
    return model
      ? estimateNativeSessionCostUsd(
          model,
          {
            inputTokens: parsed.input,
            outputTokens: parsed.output,
            cacheReadTokens: parsed.cacheRead,
            cacheWriteTokens: parsed.cacheWrite,
          },
          event.at,
        )
      : undefined;
  }
  let cost = 0;
  let total = 0;
  for (const [model, usage] of models) {
    const estimate = estimateNativeSessionCostUsd(
      model,
      {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheRead ?? 0,
        cacheWriteTokens: usage.cacheCreation ?? 0,
      },
      event.at,
    );
    if (estimate === undefined) return undefined;
    cost += estimate;
    total += usage.totalTokens;
  }
  return total === parsed.total ? cost : undefined;
}

function recordTurnReference(
  next: NativeSessionAnalyticsAccumulator,
  event: NativeSessionEvent,
  parsed: ReturnType<typeof parseTurnUsageValues>,
  alreadyRecorded: boolean,
) {
  if (
    !alreadyRecorded &&
    parsed.total > 0 &&
    next.reportedCostUsd === undefined &&
    !next.localFree
  ) {
    const estimate = turnReferenceCost(event, parsed, next.activeModel);
    if (estimate !== undefined) {
      next.turnReferenceUsd = (next.turnReferenceUsd ?? 0) + estimate;
      next.turnReferenceTokens = (next.turnReferenceTokens ?? 0) + parsed.total;
    }
  }
}

function foldUsageEvent(
  base: NativeSessionAnalyticsAccumulator,
  event: NativeSessionEvent,
): NativeSessionAnalyticsAccumulator {
  const observedModel = extractActiveModelFromEvent(event) ?? base.activeModel;
  const usage = event.usage;
  if (!usage) {
    const advanced: NativeSessionAnalyticsAccumulator = {
      ...base,
      ...(observedModel ? { activeModel: observedModel } : {}),
      lastSequence: event.sequence,
    };
    if (event.type !== 'turn.completed') return advanced;
    return settleRunningSubagents(applyTurnCompletedCounters(advanced, event), event, false);
  }
  const parsed = parseTurnUsageValues(usage);
  const turnKey = turnKeyForEvent(event);
  const alreadyRecorded =
    event.type === 'turn.completed' &&
    Boolean(turnKey) &&
    Boolean(base.usageTurnKeys?.includes(turnKey!));
  const costAlreadyRecorded =
    event.type === 'turn.completed' &&
    Boolean(turnKey) &&
    Boolean(base.costedTurnKeys?.includes(turnKey!));

  const next: NativeSessionAnalyticsAccumulator = {
    ...base,
    sessionId: event.sessionId || base.sessionId,
    ...(observedModel ? { activeModel: observedModel } : {}),
    lastSequence: event.sequence,
    ...(event.at ? { lastUsageAt: event.at } : {}),
    ...(usage.context ? { lastContextSequence: event.sequence } : {}),
  };
  applyParsedUsage(next, parsed, usage, alreadyRecorded, costAlreadyRecorded);

  recordTurnReference(next, event, parsed, alreadyRecorded);
  const hasTokens = parsed.total > 0 || parsed.explicitTotal !== undefined;
  if (event.type === 'turn.usage' && turnKey && hasTokens) {
    const existing = base.usageTurnKeys ?? [];
    const updated = existing.includes(turnKey) ? existing : [...existing, turnKey];
    next.usageTurnKeys = updated.slice(-NATIVE_ANALYTICS_MAX_TURN_KEYS);
  }
  if (event.type === 'turn.usage' && turnKey && parsed.perTurnCostUsd !== undefined) {
    const existingCosted = base.costedTurnKeys ?? [];
    const updatedCosted = existingCosted.includes(turnKey)
      ? existingCosted
      : [...existingCosted, turnKey];
    next.costedTurnKeys = updatedCosted.slice(-NATIVE_ANALYTICS_MAX_TURN_KEYS);
  }
  if (event.type !== 'turn.completed') return next;
  return settleRunningSubagents(applyTurnCompletedCounters(next, event), event, false);
}

/** An accumulator saved before calls were counted has no true total, so it keeps none. */
function countToolCall(
  base: NativeSessionAnalyticsAccumulator,
  event: NativeSessionEvent,
): NativeSessionAnalyticsAccumulator {
  if (event.type !== 'tool.started' || base.totalToolCalls === undefined) return base;
  return { ...base, totalToolCalls: base.totalToolCalls + 1 };
}

/** Prices the tokens used so far on the model they ran on, before later turns run on another. */
function foldModelSwitch(
  base: NativeSessionAnalyticsAccumulator,
  event: NativeSessionEvent,
): NativeSessionAnalyticsAccumulator {
  const { activeModel, ...rest } = base;
  const next: NativeSessionAnalyticsAccumulator = { ...rest, lastSequence: event.sequence };
  const toModel = nonEmptyString(event.data?.toModel);
  if (toModel) next.activeModel = toModel;
  const model = activeModel ?? nonEmptyString(event.data?.fromModel);
  if (
    !model ||
    base.totalTokens <= 0 ||
    base.reportedCostUsd !== undefined ||
    base.localFree ||
    base.turnReferenceTokens === base.totalTokens
  )
    return next;
  const estimate = estimateNativeSessionCostUsd(model, base, base.lastUsageAt);
  return estimate === undefined
    ? next
    : { ...next, turnReferenceUsd: estimate, turnReferenceTokens: base.totalTokens };
}

/** Fold one committed native session event into an accumulator without double-counting sequences. */
export function foldNativeSessionAnalyticsEvent(
  accumulator: NativeSessionAnalyticsAccumulator | undefined,
  event: NativeSessionEvent,
): NativeSessionAnalyticsAccumulator {
  const base = accumulator ?? createEmptySessionAnalyticsAccumulator();
  if (event.sequence <= base.lastSequence) return base;
  if (event.type === 'session.started') {
    const activeModel = extractActiveModelFromEvent(event) ?? base.activeModel;
    return {
      ...base,
      sessionId: event.sessionId || base.sessionId,
      lastSequence: event.sequence,
      ...(activeModel ? { activeModel } : {}),
    };
  }
  if (event.type === 'session.closed') {
    return settleRunningSubagents(
      { ...base, sessionId: event.sessionId || base.sessionId, lastSequence: event.sequence },
      event,
      true,
    );
  }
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
  if (event.type === 'model.switched') return foldModelSwitch(base, event);
  if (event.type === 'context.compacted') {
    return foldCompactionEvent(base, event);
  }
  if (event.type === 'turn.usage' || event.type === 'turn.completed') {
    return foldUsageEvent(base, event);
  }
  if (
    event.type === 'subagent.started' ||
    event.type === 'subagent.updated' ||
    event.type === 'subagent.completed' ||
    event.type === 'subagent.failed'
  ) {
    return foldSubagentLifecycleEvent(base, event);
  }
  if (event.type === 'tool.started' || event.type === 'tool.completed') {
    return foldSubagentToolEvent(countToolCall(base, event), event);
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
