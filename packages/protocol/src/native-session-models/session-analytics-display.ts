import {
  formatContextTokens,
  type NativeContextFillMetrics,
} from '../client-cache/native-context-meter.js';
import type {
  NativeSessionCompactionEvent,
  NativeSessionSubagentMetric,
} from '../rpc/native-session.js';

import type {
  NativeSessionAnalytics,
  NativeSessionCompactionSummary,
} from './session-analytics.js';
import { formatAnalyticsDuration, formatAnalyticsUsd } from './session-analytics-pricing.js';
import { isSubagentActiveInSession } from './session-analytics-subagent-classify.js';

export { isSubagentActiveInSession };

export interface NativeSubagentActivitySummary {
  primaryLabel: string;
  modelLabel?: string;
  activityLabel: string;
  elapsedLabel?: string;
}

export interface NativeSessionAnalyticsDisplay {
  costText: string;
  costSourceLabel: string;
  tokenItems: Array<{ label: string; value: string }>;
  totalTurns: number;
  totalUserMessages: number;
  totalAssistantMessages: number;
  compactionCount: number;
  compactionTokensReclaimed: number;
  latestCompaction?: NativeSessionCompactionSummary;
  compactionText?: string;
  activeSubagentCount: number;
  activeSubagentBadgeLabel?: string;
  subagentHeading?: string;
  subagentUsageNote?: string;
}

/** Format a subagent's resolved model label, annotating inherited parent models cleanly. */
export function formatSubagentModelLabel(
  child: Pick<NativeSessionSubagentMetric, 'model' | 'modelInherited'>,
): string | undefined {
  if (!child.model) return undefined;
  return child.modelInherited ? `${child.model} (inherited)` : child.model;
}

/** Format compact live row parts for the cross-surface active subagent progress tray. */
export function formatSubagentActivitySummary(
  child: NativeSessionSubagentMetric,
  nowMs = Date.now(),
): NativeSubagentActivitySummary {
  const prefix =
    child.agentType && !child.label.toLowerCase().startsWith(child.agentType.toLowerCase())
      ? `${child.agentType}: ${child.label}`
      : child.label;
  let elapsedLabel: string | undefined;
  if (child.status === 'running' && child.startedAt) {
    const startMs = Date.parse(child.startedAt);
    if (Number.isFinite(startMs)) {
      elapsedLabel = formatAnalyticsDuration(Math.max(0, nowMs - startMs));
    }
  } else if (child.elapsedMs !== undefined) {
    elapsedLabel = formatAnalyticsDuration(child.elapsedMs);
  }
  return {
    primaryLabel: prefix,
    ...(child.model ? { modelLabel: child.model } : {}),
    activityLabel:
      child.currentActivity || (child.status === 'running' ? 'Generating' : child.status),
    ...(elapsedLabel ? { elapsedLabel } : {}),
  };
}

/**
 * Format an inline timeline compaction divider label:
 * `Context compacted (auto) · 148k → 32k tokens`, falling back to `Context compacted`.
 */
export function formatCompactionDividerText(
  compaction: NativeSessionCompactionEvent | undefined,
): string {
  const triggerPart =
    compaction?.trigger === 'auto'
      ? 'Context compacted (auto)'
      : compaction?.trigger === 'manual'
        ? 'Context compacted (manual)'
        : 'Context compacted';
  const pre =
    typeof compaction?.preTokens === 'number' &&
    Number.isFinite(compaction.preTokens) &&
    compaction.preTokens >= 0
      ? compaction.preTokens
      : undefined;
  const post =
    typeof compaction?.postTokens === 'number' &&
    Number.isFinite(compaction.postTokens) &&
    compaction.postTokens >= 0
      ? compaction.postTokens
      : undefined;
  if (pre !== undefined && post !== undefined) {
    return `${triggerPart} · ${formatContextTokens(pre)} → ${formatContextTokens(post)} tokens`;
  }
  if (pre !== undefined) {
    return `${triggerPart} · from ${formatContextTokens(pre)} tokens`;
  }
  if (post !== undefined) {
    return `${triggerPart} · to ${formatContextTokens(post)} tokens`;
  }
  return triggerPart;
}

/** Format the compact pill label shared by Command Center and Companion headers. */
export function formatSessionAnalyticsPillLabel(
  contextFill: NativeContextFillMetrics | null | undefined,
  analytics: NativeSessionAnalytics | null | undefined,
): string | undefined {
  if (contextFill) {
    if (analytics?.compactCostLabel) {
      return `${contextFill.compactLabel} · ${analytics.compactCostLabel}`;
    }
    if (analytics?.compactTokensLabel) {
      return `${contextFill.compactLabel} · ${analytics.compactTokensLabel}`;
    }
    return contextFill.compactLabel;
  }
  if (!analytics?.hasData) return undefined;
  const parts: string[] = [];
  if (analytics.totalTokens > 0) parts.push(formatContextTokens(analytics.totalTokens));
  if (analytics.compactCostLabel) parts.push(analytics.compactCostLabel);
  if (parts.length > 0) return parts.join(' · ');
  return analytics.compactCompactionLabel ?? analytics.compactSubagentLabel;
}

/** Format a compact subagent row detail (e.g. `completed · 3.2s · 12k tok · $0.04`). */
export function formatSubagentMetricDetail(child: NativeSessionSubagentMetric): string {
  const parts: string[] = [child.status];
  if (child.status === 'running' && child.currentActivity) parts.push(child.currentActivity);
  if (child.elapsedMs !== undefined) parts.push(formatAnalyticsDuration(child.elapsedMs));
  if (child.tokens !== undefined) parts.push(`${formatContextTokens(child.tokens)} tok`);
  if (child.costUsd !== undefined) parts.push(formatAnalyticsUsd(child.costUsd));
  return parts.join(' · ');
}

function formatSubagentDisplayFields(analytics: NativeSessionAnalytics) {
  const activeSubagentCount = analytics.activeSubagentCount ?? 0;
  const activeSubagentBadgeLabel =
    activeSubagentCount > 0
      ? `${activeSubagentCount} ${activeSubagentCount === 1 ? 'subagent' : 'subagents'}`
      : undefined;
  let subagentHeading: string | undefined;
  let subagentUsageNote: string | undefined;
  if (analytics.subagentCount > 0) {
    subagentHeading =
      analytics.subagentCount === 1 ? '1 subagent' : `${analytics.subagentCount} subagents`;
    if (analytics.hasSubagentUsage) {
      const parts: string[] = [];
      if (analytics.subagentTokensTotal !== undefined) {
        parts.push(`${formatContextTokens(analytics.subagentTokensTotal)} tok`);
      }
      if (analytics.subagentCostUsdTotal !== undefined) {
        parts.push(formatAnalyticsUsd(analytics.subagentCostUsdTotal));
      }
      subagentUsageNote = parts.join(' · ');
    } else {
      subagentUsageNote = 'usage not reported by runner';
    }
  }
  return {
    activeSubagentCount,
    ...(activeSubagentBadgeLabel ? { activeSubagentBadgeLabel } : {}),
    ...(subagentHeading ? { subagentHeading } : {}),
    ...(subagentUsageNote ? { subagentUsageNote } : {}),
  };
}

/** Shared structured display labels consumed by Command Center, Companion, and CLI TUI. */
export function formatNativeSessionAnalyticsDisplay(
  analytics: NativeSessionAnalytics,
): NativeSessionAnalyticsDisplay {
  const costSourceLabel =
    analytics.costSource === 'local-free'
      ? 'Local'
      : analytics.costSource === 'reported'
        ? 'Reported'
        : analytics.costSource === 'estimated'
          ? 'Estimated'
          : 'Unavailable';
  const costText =
    analytics.costSource === 'local-free'
      ? '$0.00 local'
      : analytics.costSource === 'estimated' && analytics.costUsd !== undefined
        ? `~${formatAnalyticsUsd(analytics.costUsd)} est.`
        : analytics.costSource === 'reported' && analytics.costUsd !== undefined
          ? formatAnalyticsUsd(analytics.costUsd)
          : 'Cost unavailable';
  const tokenItems: Array<{ label: string; value: string }> = [];
  if (analytics.totalTokens > 0) {
    tokenItems.push(
      { label: 'Total', value: formatContextTokens(analytics.totalTokens) },
      { label: 'Input', value: formatContextTokens(analytics.inputTokens) },
      { label: 'Output', value: formatContextTokens(analytics.outputTokens) },
    );
    if (analytics.cacheReadTokens > 0) {
      tokenItems.push({
        label: 'Cache read',
        value: formatContextTokens(analytics.cacheReadTokens),
      });
    }
    if (analytics.cacheWriteTokens > 0) {
      tokenItems.push({
        label: 'Cache write',
        value: formatContextTokens(analytics.cacheWriteTokens),
      });
    }
    if (analytics.reasoningTokens > 0) {
      tokenItems.push({
        label: 'Reasoning',
        value: formatContextTokens(analytics.reasoningTokens),
      });
    }
  }
  let compactionText: string | undefined;
  if (analytics.compactionCount > 0) {
    const countLabel =
      analytics.compactionCount === 1 ? '1 compaction' : `${analytics.compactionCount} compactions`;
    const reclaimed =
      analytics.totalTokensReclaimed > 0
        ? ` · ${formatContextTokens(analytics.totalTokensReclaimed)} tokens reclaimed`
        : '';
    compactionText = `${countLabel}${reclaimed}`;
  }
  return {
    costText,
    costSourceLabel,
    tokenItems,
    totalTurns: analytics.totalTurns,
    totalUserMessages: analytics.totalUserMessages,
    totalAssistantMessages: analytics.totalAssistantMessages,
    compactionCount: analytics.compactionCount,
    compactionTokensReclaimed: analytics.compactionTokensReclaimed,
    ...(analytics.latestCompaction ? { latestCompaction: analytics.latestCompaction } : {}),
    ...(compactionText ? { compactionText } : {}),
    ...formatSubagentDisplayFields(analytics),
  };
}
