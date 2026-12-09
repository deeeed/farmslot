import { formatContextTokens } from '../client-cache/native-context-meter.js';
import type {
  NativeContextCompactionRecord,
  NativeSessionAnalyticsAccumulator,
  NativeSessionEvent,
  NativeSessionInfo,
  NativeSessionSubagentMetric,
} from '../rpc/native-session.js';

import {
  accumulateNativeSessionAnalytics,
  createEmptySessionAnalyticsAccumulator,
  finiteNonNegative,
  foldNativeSessionAnalyticsEvent,
  hasNativeSessionAnalyticsAccumulatorData,
  inferSubagentActivityFromTool,
  isSubagentToolCall,
  NATIVE_ANALYTICS_MAX_SUBAGENTS,
} from './session-analytics-accumulator.js';
import { estimateNativeSessionCostUsd, formatAnalyticsUsd } from './session-analytics-pricing.js';
import {
  isSubagentActiveInSession,
  resolveChildSubagentMetric,
} from './session-analytics-subagent-classify.js';

export {
  accumulateNativeSessionAnalytics,
  createEmptySessionAnalyticsAccumulator,
  foldNativeSessionAnalyticsEvent,
  hasNativeSessionAnalyticsAccumulatorData,
  inferSubagentActivityFromTool,
  isSubagentToolCall,
  NATIVE_ANALYTICS_MAX_SUBAGENTS,
};

export {
  formatCompactionDividerText,
  formatNativeSessionAnalyticsDisplay,
  formatSessionAnalyticsPillLabel,
  formatSubagentActivitySummary,
  formatSubagentMetricDetail,
  formatSubagentModelLabel,
  isSubagentActiveInSession,
  type NativeSessionAnalyticsDisplay,
  type NativeSubagentActivitySummary,
} from './session-analytics-display.js';
export {
  estimateNativeSessionCostUsd,
  formatAnalyticsDuration,
  formatAnalyticsUsd,
  type NativeSessionModelRates,
  resolveNativeSessionModelRates,
} from './session-analytics-pricing.js';

export type NativeSessionCacheEfficiencyTone = 'good' | 'fair' | 'low';
export type NativeSessionCostSource = 'local-free' | 'reported' | 'estimated' | 'unavailable';

export interface NativeSessionCompactionSummary {
  preTokens?: number;
  postTokens?: number;
  at?: string;
  trigger?: 'auto' | 'manual';
  boundaryId?: string;
}

export interface NativeSessionAnalytics {
  hasData: boolean;
  turnsWithUsage: number;
  totalTurns: number;
  totalUserMessages: number;
  totalAssistantMessages: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheHitRatePercent?: number;
  cacheEfficiencyTone?: NativeSessionCacheEfficiencyTone;
  compactionCount: number;
  compactionTokensReclaimed: number;
  totalTokensReclaimed: number;
  latestCompaction?: NativeSessionCompactionSummary;
  costUsd?: number;
  costSource: NativeSessionCostSource;
  /** Number of currently active (`running`) subagents in this session. */
  activeSubagentCount: number;
  subagentCount: number;
  subagents: NativeSessionSubagentMetric[];
  subagentTokensTotal?: number;
  subagentCostUsdTotal?: number;
  hasSubagentUsage: boolean;
  lastTokensPerSecond?: number;
  compactCostLabel?: string;
  compactTokensLabel?: string;
  compactCacheLabel?: string;
  compactCompactionLabel?: string;
  compactSubagentLabel?: string;
  compactActiveSubagentLabel?: string;
  compactSummaryLine?: string;
}

interface SubagentRollupSummary {
  subagents: NativeSessionSubagentMetric[];
  activeSubagentCount: number;
  subagentTokensTotal?: number;
  subagentCostUsdTotal?: number;
  hasSubagentUsage: boolean;
  unincludedTokens: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    reasoningTokens: number;
    totalTokens: number;
  };
  unincludedReportedCostUsd: number;
  hasUnincludedReportedCost: boolean;
  unincludedEstimatedCostUsd: number;
  hasUnincludedEstimatedCost: boolean;
  hasUnincludedUnpricedUsage: boolean;
}

function summarizeCompactions(
  records: readonly NativeContextCompactionRecord[] | undefined,
  acc: NativeSessionAnalyticsAccumulator,
): {
  compactionCount: number;
  totalTokensReclaimed: number;
  latestCompaction?: NativeSessionCompactionSummary;
} {
  let compactionCount = acc.compactionCount ?? 0;
  let totalTokensReclaimed = acc.compactionTokensReclaimed ?? 0;
  let latestCompaction: NativeSessionCompactionSummary | undefined = acc.latestCompaction
    ? { ...acc.latestCompaction }
    : undefined;
  const seenBoundaryIds = new Set<string>(acc.compactionBoundaryIds ?? []);
  if (acc.latestCompaction?.boundaryId) seenBoundaryIds.add(acc.latestCompaction.boundaryId);

  for (const record of records ?? []) {
    if (record.status !== 'confirmed') continue;
    const boundaryId = record.evidence?.boundaryId?.trim() || undefined;
    if (boundaryId && seenBoundaryIds.has(boundaryId)) continue;
    if (boundaryId) seenBoundaryIds.add(boundaryId);
    compactionCount += 1;
    const pre = finiteNonNegative(record.evidence?.preTokens);
    const post = finiteNonNegative(record.evidence?.postTokens);
    if (pre !== undefined && post !== undefined && pre > post) {
      totalTokensReclaimed += Math.round(pre - post);
    }
    const at = record.evidence?.completedAt ?? record.requestedAt;
    if (!latestCompaction || (at && (!latestCompaction.at || at > latestCompaction.at))) {
      latestCompaction = {
        ...(pre !== undefined ? { preTokens: Math.round(pre) } : {}),
        ...(post !== undefined ? { postTokens: Math.round(post) } : {}),
        ...(at ? { at } : {}),
        trigger: 'manual',
        ...(boundaryId ? { boundaryId } : {}),
      };
    }
  }
  return { compactionCount, totalTokensReclaimed, latestCompaction };
}

function accumulateChildIntoRollup(
  state: {
    tokensTotal: number;
    costTotal: number;
    hasTokens: boolean;
    hasCost: boolean;
    unincludedTokens: SubagentRollupSummary['unincludedTokens'];
    unincludedReportedCostUsd: number;
    hasUnincludedReportedCost: boolean;
    unincludedEstimatedCostUsd: number;
    hasUnincludedEstimatedCost: boolean;
    hasUnincludedUnpricedUsage: boolean;
  },
  metric: NativeSessionSubagentMetric,
  costWasEstimated: boolean,
): void {
  if (metric.tokens !== undefined) {
    state.tokensTotal += metric.tokens;
    state.hasTokens = true;
  }
  if (metric.costUsd !== undefined) {
    state.costTotal += metric.costUsd;
    state.hasCost = true;
  }
  if (metric.usageIncludedInParent !== false) return;
  state.unincludedTokens.inputTokens += metric.inputTokens ?? 0;
  state.unincludedTokens.outputTokens += metric.outputTokens ?? 0;
  state.unincludedTokens.cacheReadTokens += metric.cacheReadTokens ?? 0;
  state.unincludedTokens.cacheWriteTokens += metric.cacheWriteTokens ?? 0;
  state.unincludedTokens.reasoningTokens += metric.reasoningTokens ?? 0;
  state.unincludedTokens.totalTokens += metric.tokens ?? 0;
  if (metric.costUsd === undefined) {
    if ((metric.tokens ?? 0) > 0) state.hasUnincludedUnpricedUsage = true;
    return;
  }
  if (costWasEstimated) {
    state.unincludedEstimatedCostUsd += metric.costUsd;
    state.hasUnincludedEstimatedCost = true;
  } else {
    state.unincludedReportedCostUsd += metric.costUsd;
    state.hasUnincludedReportedCost = true;
  }
}

function summarizeSubagents(
  rawSubagents: readonly NativeSessionSubagentMetric[],
  evicted: NativeSessionAnalyticsAccumulator['evictedSubagentTotals'],
  parentModel: string | undefined,
  sessionState: NativeSessionInfo['state'] | undefined,
  fallbackAt: string | undefined,
): SubagentRollupSummary {
  const subagents: NativeSessionSubagentMetric[] = [];
  let activeSubagentCount = 0;
  for (const snap of Object.values(evicted?.evictedActiveSnapshots ?? {})) {
    const snapStatus = snap.status ?? 'running';
    if (isSubagentActiveInSession({ status: snapStatus, async: snap.async }, sessionState)) {
      activeSubagentCount += 1;
    }
  }
  const state = {
    tokensTotal: evicted?.tokens ?? 0,
    costTotal: evicted?.costUsd ?? 0,
    hasTokens: evicted?.hasTokens === true,
    hasCost: evicted?.hasCost === true,
    unincludedTokens: {
      inputTokens: evicted?.unincludedInputTokens ?? 0,
      outputTokens: evicted?.unincludedOutputTokens ?? 0,
      cacheReadTokens: evicted?.unincludedCacheReadTokens ?? 0,
      cacheWriteTokens: evicted?.unincludedCacheWriteTokens ?? 0,
      reasoningTokens: evicted?.unincludedReasoningTokens ?? 0,
      totalTokens: evicted?.unincludedTotalTokens ?? 0,
    },
    unincludedReportedCostUsd: evicted?.unincludedReportedCostUsd ?? 0,
    hasUnincludedReportedCost: evicted?.hasUnincludedReportedCost === true,
    unincludedEstimatedCostUsd: evicted?.unincludedEstimatedCostUsd ?? 0,
    hasUnincludedEstimatedCost: evicted?.hasUnincludedEstimatedCost === true,
    hasUnincludedUnpricedUsage: (evicted?.unincludedUnpricedCount ?? 0) > 0,
  };
  for (const rawChild of rawSubagents) {
    const { metric, costWasEstimated } = resolveChildSubagentMetric(
      rawChild,
      parentModel,
      fallbackAt,
    );
    subagents.push(metric);
    if (isSubagentActiveInSession(metric, sessionState)) activeSubagentCount += 1;
    accumulateChildIntoRollup(state, metric, costWasEstimated);
  }
  return {
    subagents,
    activeSubagentCount,
    ...(state.hasTokens ? { subagentTokensTotal: Math.round(state.tokensTotal) } : {}),
    ...(state.hasCost ? { subagentCostUsdTotal: state.costTotal } : {}),
    hasSubagentUsage: state.hasTokens || state.hasCost,
    unincludedTokens: state.unincludedTokens,
    unincludedReportedCostUsd: state.unincludedReportedCostUsd,
    hasUnincludedReportedCost: state.hasUnincludedReportedCost,
    unincludedEstimatedCostUsd: state.unincludedEstimatedCostUsd,
    hasUnincludedEstimatedCost: state.hasUnincludedEstimatedCost,
    hasUnincludedUnpricedUsage: state.hasUnincludedUnpricedUsage,
  };
}

function resolveCost(
  acc: NativeSessionAnalyticsAccumulator,
  model: string | undefined,
  subagentRollup: SubagentRollupSummary,
): { costUsd?: number; costSource: NativeSessionCostSource; compactCostLabel?: string } {
  const extraReported = subagentRollup.hasUnincludedReportedCost
    ? subagentRollup.unincludedReportedCostUsd
    : 0;
  const extraEstimated = subagentRollup.hasUnincludedEstimatedCost
    ? subagentRollup.unincludedEstimatedCostUsd
    : 0;
  const hasExtraCost =
    subagentRollup.hasUnincludedReportedCost || subagentRollup.hasUnincludedEstimatedCost;
  const totalExtraCost = extraReported + extraEstimated;

  if (
    acc.localFree &&
    !(acc.reportedCostUsd !== undefined && acc.reportedCostUsd > 0) &&
    !(totalExtraCost > 0) &&
    !subagentRollup.hasUnincludedUnpricedUsage
  ) {
    return { costUsd: 0, costSource: 'local-free', compactCostLabel: '$0.00 local' };
  }
  if (subagentRollup.hasUnincludedUnpricedUsage) {
    return { costSource: 'unavailable' };
  }
  if (acc.reportedCostUsd !== undefined && Number.isFinite(acc.reportedCostUsd)) {
    const combined = acc.reportedCostUsd + totalExtraCost;
    const source: NativeSessionCostSource = subagentRollup.hasUnincludedEstimatedCost
      ? 'estimated'
      : 'reported';
    return {
      costUsd: combined,
      costSource: source,
      compactCostLabel:
        source === 'estimated' ? `~${formatAnalyticsUsd(combined)}` : formatAnalyticsUsd(combined),
    };
  }
  const parentEstimated = estimateNativeSessionCostUsd(model, acc, acc.lastUsageAt);
  if (parentEstimated !== undefined && Number.isFinite(parentEstimated)) {
    const combined = parentEstimated + totalExtraCost;
    return {
      costUsd: combined,
      costSource: 'estimated',
      compactCostLabel: `~${formatAnalyticsUsd(combined)}`,
    };
  }
  const parentHasTokens = acc.totalTokens > 0 || acc.inputTokens > 0 || acc.outputTokens > 0;
  if (hasExtraCost && !parentHasTokens) {
    const source: NativeSessionCostSource = subagentRollup.hasUnincludedEstimatedCost
      ? 'estimated'
      : 'reported';
    return {
      costUsd: totalExtraCost,
      costSource: source,
      compactCostLabel:
        source === 'estimated'
          ? `~${formatAnalyticsUsd(totalExtraCost)}`
          : formatAnalyticsUsd(totalExtraCost),
    };
  }
  return { costSource: 'unavailable' };
}

function resolveCacheEfficiency(tokens: {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}): {
  cacheHitRatePercent?: number;
  cacheEfficiencyTone?: NativeSessionCacheEfficiencyTone;
  compactCacheLabel?: string;
} {
  if (tokens.cacheReadTokens <= 0 && tokens.cacheWriteTokens <= 0) return {};
  const denom = tokens.inputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens;
  if (denom <= 0) return {};
  const pct = Math.max(0, Math.min(100, Math.round((tokens.cacheReadTokens / denom) * 100)));
  const tone: NativeSessionCacheEfficiencyTone = pct >= 70 ? 'good' : pct >= 35 ? 'fair' : 'low';
  return {
    cacheHitRatePercent: pct,
    cacheEfficiencyTone: tone,
    compactCacheLabel: `${pct}% cache`,
  };
}

function matchesSessionAccumulator(
  session: Partial<Pick<NativeSessionInfo, 'id'>> | undefined,
  cumulative: NativeSessionAnalyticsAccumulator | undefined,
): NativeSessionAnalyticsAccumulator | undefined {
  if (!cumulative) return undefined;
  // Guard on sessionId only: a resumed session gets a new generation while retaining prior
  // conversation events and cumulative totals across generations.
  if (cumulative.sessionId && session?.id && cumulative.sessionId !== session.id) return undefined;
  return cumulative;
}

function buildCompactLabels(input: {
  totalTokens: number;
  compactionCount: number;
  subagentCount: number;
  activeSubagentCount: number;
  compactCostLabel?: string;
  compactCacheLabel?: string;
}) {
  const compactTokensLabel =
    input.totalTokens > 0 ? `${formatContextTokens(input.totalTokens)} tok` : undefined;
  const compactCompactionLabel =
    input.compactionCount > 0
      ? input.compactionCount === 1
        ? '1 compact'
        : `${input.compactionCount} compactions`
      : undefined;
  const compactSubagentLabel =
    input.subagentCount > 0
      ? `${input.subagentCount} ${input.subagentCount === 1 ? 'subagent' : 'subagents'}`
      : undefined;
  const compactActiveSubagentLabel =
    input.activeSubagentCount > 0
      ? `${input.activeSubagentCount} ${input.activeSubagentCount === 1 ? 'subagent' : 'subagents'}`
      : undefined;
  const summaryParts = [
    input.compactCostLabel,
    compactTokensLabel,
    input.compactCacheLabel,
    compactCompactionLabel,
    compactSubagentLabel,
  ].filter((part): part is string => Boolean(part));
  return {
    ...(input.compactCostLabel ? { compactCostLabel: input.compactCostLabel } : {}),
    ...(compactTokensLabel ? { compactTokensLabel } : {}),
    ...(compactCompactionLabel ? { compactCompactionLabel } : {}),
    ...(compactSubagentLabel ? { compactSubagentLabel } : {}),
    ...(compactActiveSubagentLabel ? { compactActiveSubagentLabel } : {}),
    ...(summaryParts.length ? { compactSummaryLine: summaryParts.join(' · ') } : {}),
  };
}

/**
 * Single source of truth for live session cost, token breakdown, cache efficiency,
 * compaction savings, and subagent analytics across Command Center, Companion, and CLI TUI.
 */
export function deriveNativeSessionAnalytics(input: {
  session?: Pick<NativeSessionInfo, 'runner' | 'model' | 'observedModel' | 'contextCompactions'> &
    Partial<Pick<NativeSessionInfo, 'id' | 'generation' | 'state'>>;
  events: readonly NativeSessionEvent[];
  cumulative?: NativeSessionAnalyticsAccumulator;
}): NativeSessionAnalytics {
  const acc = accumulateNativeSessionAnalytics(
    input.events,
    matchesSessionAccumulator(input.session, input.cumulative),
  );
  const model = input.session?.observedModel ?? input.session?.model ?? acc.activeModel;
  const subagentRollup = summarizeSubagents(
    acc.subagents ?? [],
    acc.evictedSubagentTotals,
    model,
    input.session?.state,
    acc.lastUsageAt,
  );
  const extra = subagentRollup.unincludedTokens;
  const inputTokens = Math.round(acc.inputTokens + extra.inputTokens);
  const outputTokens = Math.round(acc.outputTokens + extra.outputTokens);
  const cacheReadTokens = Math.round(acc.cacheReadTokens + extra.cacheReadTokens);
  const cacheWriteTokens = Math.round(acc.cacheWriteTokens + extra.cacheWriteTokens);
  const reasoningTokens = Math.round(acc.reasoningTokens + extra.reasoningTokens);
  const totalTokens = Math.round(acc.totalTokens + extra.totalTokens);
  const cache = resolveCacheEfficiency({ inputTokens, cacheReadTokens, cacheWriteTokens });
  const compactions = summarizeCompactions(input.session?.contextCompactions, acc);
  const cost = resolveCost(acc, model, subagentRollup);
  const totalTurns = acc.totalTurns ?? 0;
  const totalUserMessages = acc.totalUserMessages ?? 0;
  const totalAssistantMessages = acc.totalAssistantMessages ?? 0;
  const labels = buildCompactLabels({
    totalTokens,
    compactionCount: compactions.compactionCount,
    subagentCount: acc.subagentCount,
    activeSubagentCount: subagentRollup.activeSubagentCount,
    compactCostLabel: cost.compactCostLabel,
    compactCacheLabel: cache.compactCacheLabel,
  });
  const hasData =
    totalTokens > 0 ||
    cost.costSource !== 'unavailable' ||
    compactions.compactionCount > 0 ||
    acc.subagentCount > 0 ||
    totalTurns > 0 ||
    totalUserMessages > 0 ||
    totalAssistantMessages > 0;

  return {
    hasData,
    turnsWithUsage: acc.turnsWithUsage,
    totalTurns,
    totalUserMessages,
    totalAssistantMessages,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
    ...cache,
    compactionCount: compactions.compactionCount,
    compactionTokensReclaimed: compactions.totalTokensReclaimed,
    totalTokensReclaimed: compactions.totalTokensReclaimed,
    ...(compactions.latestCompaction ? { latestCompaction: compactions.latestCompaction } : {}),
    ...(cost.costUsd !== undefined ? { costUsd: cost.costUsd } : {}),
    costSource: cost.costSource,
    activeSubagentCount: subagentRollup.activeSubagentCount,
    subagentCount: acc.subagentCount,
    subagents: subagentRollup.subagents,
    ...(subagentRollup.subagentTokensTotal !== undefined
      ? { subagentTokensTotal: subagentRollup.subagentTokensTotal }
      : {}),
    ...(subagentRollup.subagentCostUsdTotal !== undefined
      ? { subagentCostUsdTotal: subagentRollup.subagentCostUsdTotal }
      : {}),
    hasSubagentUsage: subagentRollup.hasSubagentUsage,
    ...(acc.lastTokensPerSecond !== undefined
      ? { lastTokensPerSecond: acc.lastTokensPerSecond }
      : {}),
    ...labels,
  };
}
