// chat-analytics-view.ts — compact TUI header analytics segments and `/stats` formatting.

import {
  deriveNativeSessionAnalytics,
  formatNativeSessionAnalyticsDisplay,
  formatSubagentMetricDetail,
  type NativeSessionAnalytics,
  type NativeSessionInfo,
} from '@farmslot/protocol';
import {
  type NativeContextFillMetrics,
  type NativeConversationSnapshot,
  resolveNativeSessionContextFill,
} from '@farmslot/protocol/client-cache';

import type { ChatSlashAction } from './chat-view-model.js';

export interface TuiAnalyticsAnsi {
  green: (s: string) => string;
  yellow: (s: string) => string;
  red: (s: string) => string;
  dim: (s: string) => string;
  cyan: (s: string) => string;
}

/**
 * Format compact live analytics segments for the `farmslot chat` header bar:
 * e.g. `42% ctx · 88% cache · $0.48 · 1 compact` (or `$0.00 local`).
 */
export function formatTuiAnalyticsHeaderSegments(
  contextFill: NativeContextFillMetrics | undefined,
  analytics: NativeSessionAnalytics | undefined,
  style: TuiAnalyticsAnsi,
): string[] {
  const parts: string[] = [];
  if (contextFill) {
    const ctxStyle =
      contextFill.tone === 'critical'
        ? style.red
        : contextFill.tone === 'warn'
          ? style.yellow
          : style.green;
    parts.push(ctxStyle(`${contextFill.compactLabel} ctx`));
  }
  if (analytics?.compactCacheLabel) {
    const cacheStyle =
      analytics.cacheEfficiencyTone === 'good'
        ? style.green
        : analytics.cacheEfficiencyTone === 'low'
          ? style.yellow
          : style.dim;
    parts.push(cacheStyle(analytics.compactCacheLabel));
  }
  if (analytics?.compactCostLabel) {
    parts.push(style.dim(analytics.compactCostLabel));
  } else if (!contextFill && analytics?.compactTokensLabel) {
    parts.push(style.dim(analytics.compactTokensLabel));
  }
  if (analytics?.compactCompactionLabel) {
    parts.push(style.dim(analytics.compactCompactionLabel));
  }
  if (analytics?.compactSubagentLabel) {
    parts.push(style.dim(analytics.compactSubagentLabel));
  }
  if (parts.length === 0) return [];
  return [parts.join(style.dim(' · '))];
}

/** Format the local `/stats` (alias `/cost`) report without hitting the LLM. */
export function formatTuiStatsReport(input: {
  session?: NativeSessionInfo;
  contextFill?: NativeContextFillMetrics | null;
  analytics: NativeSessionAnalytics;
}): string {
  const { session, contextFill, analytics } = input;
  if (!session) return 'Stats: no active session attached.';
  const model = session.observedModel ?? session.model;
  const header = `Stats (${model ? `${session.runner}/${model}` : session.runner})`;
  if (!contextFill && !analytics.hasData) {
    return `${header}: no usage telemetry recorded yet.`;
  }
  const view = formatNativeSessionAnalyticsDisplay(analytics);
  const lines: string[] = [header];
  if (contextFill) {
    lines.push(
      `  Context: ${contextFill.detailLabel} (${contextFill.source === 'reported' ? 'reported' : 'estimated'})`,
    );
  }
  const costBits = [`Cost: ${view.costText} (${view.costSourceLabel})`];
  if (analytics.compactCacheLabel) costBits.push(`Cache: ${analytics.compactCacheLabel}`);
  lines.push(`  ${costBits.join(' · ')}`);
  if (view.tokenItems.length > 0) {
    const tokenLine = view.tokenItems.map((item) => `${item.label} ${item.value}`).join(' · ');
    lines.push(`  Tokens: ${tokenLine}`);
  }
  if (view.compactionText) {
    lines.push(`  Compactions: ${view.compactionText}`);
  }
  if (view.subagentHeading) {
    const note = view.subagentUsageNote ? ` (${view.subagentUsageNote})` : '';
    lines.push(`  Subagents: ${view.subagentHeading}${note}`);
    for (const child of analytics.subagents.slice(-5)) {
      lines.push(`    - ${child.label} (${formatSubagentMetricDetail(child)})`);
    }
  }
  return lines.join('\n');
}

export const SIMPLE_CHAT_SLASH_ACTIONS: Readonly<Record<string, ChatSlashAction>> = {
  '/quiet': { kind: 'display-mode', mode: 'quiet' },
  '/standard': { kind: 'display-mode', mode: 'standard' },
  '/verbose': { kind: 'display-mode', mode: 'verbose' },
  '/stop': { kind: 'stop' },
  '/interrupt': { kind: 'stop' },
  '/start': { kind: 'start-copilot' },
  '/detach': { kind: 'detach' },
  '/quit': { kind: 'detach' },
  '/exit': { kind: 'detach' },
  '/sessions': { kind: 'sessions' },
  '/help': { kind: 'help' },
  '/diff': { kind: 'diff' },
  '/stats': { kind: 'stats' },
  '/cost': { kind: 'stats' },
};

/** Handle pure local notice slash actions (`/help`, `/stats`, `/cost`, parse errors) without RPCs. */
export function resolveLocalNoticeAction(
  action: ChatSlashAction,
  helpLine: string,
  session: NativeSessionInfo | undefined,
  snapshot: Pick<NativeConversationSnapshot, 'events' | 'analytics'> | undefined,
  retainedContextFill?: NativeContextFillMetrics | null,
): string | undefined {
  if (action.kind === 'error') return action.message;
  if (action.kind === 'help') return helpLine;
  if (action.kind !== 'stats') return undefined;
  const events = snapshot?.events ?? [];
  const contextFill = resolveNativeSessionContextFill(session, events, retainedContextFill);
  const analytics = deriveNativeSessionAnalytics({
    session,
    events,
    cumulative: snapshot?.analytics,
  });
  return formatTuiStatsReport({ session, contextFill, analytics });
}
