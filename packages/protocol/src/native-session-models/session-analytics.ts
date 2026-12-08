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
  isSubagentToolCall,
  NATIVE_ANALYTICS_MAX_SUBAGENTS,
} from './session-analytics-accumulator.js';
import { estimateNativeSessionCostUsd, formatAnalyticsUsd } from './session-analytics-pricing.js';

export {
  accumulateNativeSessionAnalytics,
  createEmptySessionAnalyticsAccumulator,
  foldNativeSessionAnalyticsEvent,
  hasNativeSessionAnalyticsAccumulatorData,
  isSubagentToolCall,
  NATIVE_ANALYTICS_MAX_SUBAGENTS,
};

export {
  formatCompactionDividerText,
  formatNativeSessionAnalyticsDisplay,
  formatSessionAnalyticsPillLabel,
  formatSubagentMetricDetail,
  type NativeSessionAnalyticsDisplay,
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
  compactSummaryLine?: string;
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

function resolveCost(
  acc: NativeSessionAnalyticsAccumulator,
  model: string | undefined,
): { costUsd?: number; costSource: NativeSessionCostSource; compactCostLabel?: string } {
  if (acc.localFree && !(acc.reportedCostUsd !== undefined && acc.reportedCostUsd > 0)) {
    return { costUsd: 0, costSource: 'local-free', compactCostLabel: '$0.00 local' };
  }
  if (acc.reportedCostUsd !== undefined && Number.isFinite(acc.reportedCostUsd)) {
    return {
      costUsd: acc.reportedCostUsd,
      costSource: 'reported',
      compactCostLabel: formatAnalyticsUsd(acc.reportedCostUsd),
    };
  }
  const estimated = estimateNativeSessionCostUsd(model, acc, acc.lastUsageAt);
  if (estimated !== undefined && Number.isFinite(estimated)) {
    return {
      costUsd: estimated,
      costSource: 'estimated',
      compactCostLabel: `~${formatAnalyticsUsd(estimated)}`,
    };
  }
  return { costSource: 'unavailable' };
}

function resolveCacheEfficiency(acc: NativeSessionAnalyticsAccumulator): {
  cacheHitRatePercent?: number;
  cacheEfficiencyTone?: NativeSessionCacheEfficiencyTone;
  compactCacheLabel?: string;
} {
  if (acc.cacheReadTokens <= 0 && acc.cacheWriteTokens <= 0) return {};
  const denom = acc.inputTokens + acc.cacheReadTokens + acc.cacheWriteTokens;
  if (denom <= 0) return {};
  const pct = Math.max(0, Math.min(100, Math.round((acc.cacheReadTokens / denom) * 100)));
  const tone: NativeSessionCacheEfficiencyTone = pct >= 70 ? 'good' : pct >= 35 ? 'fair' : 'low';
  return {
    cacheHitRatePercent: pct,
    cacheEfficiencyTone: tone,
    compactCacheLabel: `${pct}% cache`,
  };
}

function summarizeSubagentTotals(subagents: readonly NativeSessionSubagentMetric[]): {
  subagentTokensTotal?: number;
  subagentCostUsdTotal?: number;
  hasSubagentUsage: boolean;
} {
  let tokensTotal = 0;
  let costTotal = 0;
  let hasTokens = false;
  let hasCost = false;
  for (const child of subagents) {
    if (child.tokens !== undefined) {
      tokensTotal += child.tokens;
      hasTokens = true;
    }
    if (child.costUsd !== undefined) {
      costTotal += child.costUsd;
      hasCost = true;
    }
  }
  return {
    ...(hasTokens ? { subagentTokensTotal: Math.round(tokensTotal) } : {}),
    ...(hasCost ? { subagentCostUsdTotal: costTotal } : {}),
    hasSubagentUsage: hasTokens || hasCost,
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

/**
 * Single source of truth for live session cost, token breakdown, cache efficiency,
 * compaction savings, and subagent analytics across Command Center, Companion, and CLI TUI.
 */
export function deriveNativeSessionAnalytics(input: {
  session?: Pick<NativeSessionInfo, 'runner' | 'model' | 'observedModel' | 'contextCompactions'> &
    Partial<Pick<NativeSessionInfo, 'id' | 'generation'>>;
  events: readonly NativeSessionEvent[];
  cumulative?: NativeSessionAnalyticsAccumulator;
}): NativeSessionAnalytics {
  const acc = accumulateNativeSessionAnalytics(
    input.events,
    matchesSessionAccumulator(input.session, input.cumulative),
  );
  const model = input.session?.observedModel ?? input.session?.model;
  const cache = resolveCacheEfficiency(acc);
  const compactions = summarizeCompactions(input.session?.contextCompactions, acc);
  const cost = resolveCost(acc, model);
  const totalTurns = acc.totalTurns ?? 0;
  const totalUserMessages = acc.totalUserMessages ?? 0;
  const totalAssistantMessages = acc.totalAssistantMessages ?? 0;
  const subagents = acc.subagents ?? [];
  const subagentTotals = summarizeSubagentTotals(subagents);
  const compactTokensLabel =
    acc.totalTokens > 0 ? `${formatContextTokens(acc.totalTokens)} tok` : undefined;
  const compactCompactionLabel =
    compactions.compactionCount > 0
      ? compactions.compactionCount === 1
        ? '1 compact'
        : `${compactions.compactionCount} compactions`
      : undefined;
  const compactSubagentLabel =
    acc.subagentCount > 0
      ? `${acc.subagentCount} ${acc.subagentCount === 1 ? 'subagent' : 'subagents'}`
      : undefined;
  const summaryParts = [
    cost.compactCostLabel,
    compactTokensLabel,
    cache.compactCacheLabel,
    compactCompactionLabel,
    compactSubagentLabel,
  ].filter((part): part is string => Boolean(part));
  const hasData =
    acc.totalTokens > 0 ||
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
    inputTokens: Math.round(acc.inputTokens),
    outputTokens: Math.round(acc.outputTokens),
    cacheReadTokens: Math.round(acc.cacheReadTokens),
    cacheWriteTokens: Math.round(acc.cacheWriteTokens),
    reasoningTokens: Math.round(acc.reasoningTokens),
    totalTokens: Math.round(acc.totalTokens),
    ...cache,
    compactionCount: compactions.compactionCount,
    compactionTokensReclaimed: compactions.totalTokensReclaimed,
    totalTokensReclaimed: compactions.totalTokensReclaimed,
    ...(compactions.latestCompaction ? { latestCompaction: compactions.latestCompaction } : {}),
    ...(cost.costUsd !== undefined ? { costUsd: cost.costUsd } : {}),
    costSource: cost.costSource,
    subagentCount: acc.subagentCount,
    subagents,
    ...subagentTotals,
    ...(acc.lastTokensPerSecond !== undefined
      ? { lastTokensPerSecond: acc.lastTokensPerSecond }
      : {}),
    ...(cost.compactCostLabel ? { compactCostLabel: cost.compactCostLabel } : {}),
    ...(compactTokensLabel ? { compactTokensLabel } : {}),
    ...(compactCompactionLabel ? { compactCompactionLabel } : {}),
    ...(compactSubagentLabel ? { compactSubagentLabel } : {}),
    ...(summaryParts.length ? { compactSummaryLine: summaryParts.join(' · ') } : {}),
  };
}
