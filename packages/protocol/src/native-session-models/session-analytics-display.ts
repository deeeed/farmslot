import {
  formatContextTokens,
  type NativeContextFillMetrics,
} from '../client-cache/native-context-meter.js';
import type { NativeSessionSubagentMetric } from '../rpc/native-session.js';

import type { NativeSessionAnalytics } from './session-analytics.js';
import { formatAnalyticsDuration, formatAnalyticsUsd } from './session-analytics-pricing.js';

export interface NativeSessionAnalyticsDisplay {
  costText: string;
  costSourceLabel: string;
  tokenItems: Array<{ label: string; value: string }>;
  compactionText?: string;
  subagentHeading?: string;
  subagentUsageNote?: string;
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
  if (child.elapsedMs !== undefined) parts.push(formatAnalyticsDuration(child.elapsedMs));
  if (child.tokens !== undefined) parts.push(`${formatContextTokens(child.tokens)} tok`);
  if (child.costUsd !== undefined) parts.push(formatAnalyticsUsd(child.costUsd));
  return parts.join(' · ');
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
        ? ` · -${formatContextTokens(analytics.totalTokensReclaimed)} tokens reclaimed`
        : '';
    compactionText = `${countLabel}${reclaimed}`;
  }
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
    costText,
    costSourceLabel,
    tokenItems,
    ...(compactionText ? { compactionText } : {}),
    ...(subagentHeading ? { subagentHeading } : {}),
    ...(subagentUsageNote ? { subagentUsageNote } : {}),
  };
}
