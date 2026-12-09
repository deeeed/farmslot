// chat-analytics-view.ts — compact TUI header analytics segments, live subagent tray, and `/stats` formatting.

import {
  deriveNativeSessionAnalytics,
  formatNativeSessionAnalyticsDisplay,
  formatSubagentActivitySummary,
  formatSubagentMetricDetail,
  formatSubagentModelLabel,
  isSubagentActiveInSession,
  type NativeSessionAnalytics,
  type NativeSessionInfo,
} from '@farmslot/protocol';
import {
  type NativeContextFillMetrics,
  type NativeConversationSnapshot,
  resolveNativeSessionContextFill,
} from '@farmslot/protocol/client-cache';

import { sanitizeTerminalText } from '../commands/chat-model.js';

import { formatElapsedDuration, formatTokensPerSecond } from './chat-telemetry.js';
import type { ChatSlashAction } from './chat-view-model.js';

const MAX_VISIBLE_TUI_SUBAGENT_ROWS = 5;

export interface TuiAnalyticsAnsi {
  green: (s: string) => string;
  yellow: (s: string) => string;
  red: (s: string) => string;
  dim: (s: string) => string;
  cyan: (s: string) => string;
}

/**
 * Format compact live analytics segments for the `farmslot chat` header bar:
 * e.g. `42% ctx · 88% cache · $0.48 · 1 compact · 2 subagents active` (or `$0.00 local`).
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
          ? style.red
          : style.yellow;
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
  if ((analytics?.activeSubagentCount ?? 0) > 0) {
    const count = analytics!.activeSubagentCount;
    const label = `${count} ${count === 1 ? 'subagent' : 'subagents'} active`;
    parts.push(style.green(label));
  } else if (analytics?.compactSubagentLabel) {
    parts.push(style.dim(analytics.compactSubagentLabel));
  }
  if (parts.length === 0) return [];
  return [parts.join(style.dim(' · '))];
}

function clampTuiLine(text: string, maxCols: number): string {
  if (text.length <= maxCols) return text;
  return `${text.slice(0, Math.max(1, maxCols - 1)).trimEnd()}…`;
}

function resolveTuiTrayMaxRows(terminalRows?: number): number {
  if (terminalRows === undefined) return MAX_VISIBLE_TUI_SUBAGENT_ROWS;
  if (terminalRows <= 12) return 0;
  if (terminalRows <= 18) return 1;
  if (terminalRows <= 24) return 2;
  return MAX_VISIBLE_TUI_SUBAGENT_ROWS;
}

/**
 * Format compact live subagent progress lines anchored right above the TUI composer:
 * `● self: Audit routes · gemini-4-neon-high   Reading file · 50s`
 * Respects terminal height & width so the composer prompt and editor remain visible in short panes.
 */
export function formatTuiActiveSubagentsTray(
  analytics: NativeSessionAnalytics | undefined,
  sessionState: NativeSessionInfo['state'] | undefined,
  nowMs: number,
  style: TuiAnalyticsAnsi,
  viewport?: { rows?: number; columns?: number },
): string {
  const active = (analytics?.subagents ?? []).filter((child) =>
    isSubagentActiveInSession(child, sessionState),
  );
  const totalActive = Math.max(analytics?.activeSubagentCount ?? 0, active.length);
  if (totalActive === 0) return '';
  const maxRows = resolveTuiTrayMaxRows(viewport?.rows);
  if (maxRows === 0) return '';
  if (viewport?.columns !== undefined && viewport.columns < 34) return '';
  const maxCols = Math.max(32, (viewport?.columns ?? 120) - 2);
  const visible = active.slice(0, maxRows);
  const overflow = Math.max(0, totalActive - visible.length);
  const lines = visible.map((child) => {
    const summary = formatSubagentActivitySummary(child, nowMs);
    const safeLabel = sanitizeTerminalText(summary.primaryLabel);
    const safeModel = summary.modelLabel ? sanitizeTerminalText(summary.modelLabel) : '';
    const rightParts = [
      sanitizeTerminalText(summary.activityLabel),
      summary.elapsedLabel ? sanitizeTerminalText(summary.elapsedLabel) : undefined,
    ]
      .filter(Boolean)
      .join(' · ');
    const safeRight = clampTuiLine(rightParts, Math.max(8, Math.floor(maxCols * 0.45)));
    const leftBudget = Math.max(4, maxCols - safeRight.length - 5);
    const rawLeft = safeModel ? `${safeLabel} · ${safeModel}` : safeLabel;
    const clippedLeft = clampTuiLine(rawLeft, leftBudget);
    const sepIdx = safeModel ? clippedLeft.indexOf(' · ') : -1;
    const styledLeft =
      sepIdx > 0
        ? `${clippedLeft.slice(0, sepIdx)}${style.dim(clippedLeft.slice(sepIdx))}`
        : clippedLeft;
    return `${style.green('●')} ${styledLeft}   ${style.dim(safeRight)}`;
  });
  if (overflow > 0) {
    lines.push(style.dim(clampTuiLine(`  +${overflow} more running`, maxCols)));
  }
  return lines.join('\n');
}

/** Resolve the TUI composer prompt label and prepend the compact active subagent tray when running. */
export function resolveTuiComposerPrompt(input: {
  questionStep?: { current: number; total: number };
  cardFocusKind?: string;
  hasInteractiveCard?: boolean;
  hasActiveRequest?: boolean;
  notice?: string | null;
  isRunningOrWaiting: boolean;
  stoppedCopilot: boolean;
  analytics: NativeSessionAnalytics | undefined;
  sessionState: NativeSessionInfo['state'] | undefined;
  nowMs: number;
  viewport?: { rows?: number; columns?: number };
  style: TuiAnalyticsAnsi & {
    boldCyan: (s: string) => string;
    boldYellow: (s: string) => string;
    boldGreen: (s: string) => string;
    magenta: (s: string) => string;
  };
}): { basePrompt: string; text: string; footer: string } {
  const { style } = input;
  const basePrompt = input.questionStep
    ? style.boldCyan(
        `answer ${input.questionStep.current}/${Math.max(1, input.questionStep.total)}>`,
      )
    : input.cardFocusKind
      ? style.boldYellow(`[Card Focus: ${input.cardFocusKind} · Esc to type]`)
      : input.isRunningOrWaiting
        ? style.boldYellow('steer/queue>')
        : input.stoppedCopilot
          ? style.yellow('stopped (/start to launch)>')
          : style.boldGreen('message>');
  const cardHint = input.cardFocusKind
    ? `Card Focus (${input.cardFocusKind}) · Esc:return to composer`
    : `${input.hasInteractiveCard && !input.hasActiveRequest && !input.stoppedCopilot ? 'Tab/Ctrl+K:card · ' : ''}Enter:send · Shift+Enter:newline · Ctrl+O:mode · Esc:interrupt/sessions · Ctrl+C/D:detach`;
  const footer = [
    ...(input.notice ? [style.magenta(sanitizeTerminalText(input.notice))] : []),
    input.cardFocusKind ? style.yellow(cardHint) : style.dim(cardHint),
  ].join('\n');
  return {
    basePrompt,
    text: composeTuiComposerPromptWithSubagents(
      basePrompt,
      input.analytics,
      input.sessionState,
      input.nowMs,
      style,
      input.viewport,
    ),
    footer,
  };
}

/** Format the live TUI spinner text while the active runner turn is executing. */
export function formatTuiRunningLoaderText(
  runnerLabel: string,
  telemetry: {
    activeTool?: { name: string; elapsedMs: number } | null;
    isStreaming?: boolean;
    tokensPerSecond?: number;
  },
): string {
  const parts: string[] = [];
  if (telemetry.activeTool) {
    parts.push(
      `⏳ ${sanitizeTerminalText(telemetry.activeTool.name)} ${formatElapsedDuration(telemetry.activeTool.elapsedMs)}`,
    );
  } else if (telemetry.isStreaming && telemetry.tokensPerSecond !== undefined) {
    const rate = formatTokensPerSecond(telemetry.tokensPerSecond);
    if (rate) parts.push(rate);
  }
  const suffix = parts.length > 0 ? ` · ${parts.join(' · ')}` : '';
  return `${runnerLabel} is running…${suffix} (Esc to interrupt)`;
}

/** Combine the compact active subagent progress tray with the composer prompt label. */
export function composeTuiComposerPromptWithSubagents(
  promptLabel: string,
  analytics: NativeSessionAnalytics | undefined,
  sessionState: NativeSessionInfo['state'] | undefined,
  nowMs: number,
  style: TuiAnalyticsAnsi,
  viewport?: { rows?: number; columns?: number },
): string {
  const tray = formatTuiActiveSubagentsTray(analytics, sessionState, nowMs, style, viewport);
  return tray ? `${tray}\n${promptLabel}` : promptLabel;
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
      const modelLabel = formatSubagentModelLabel(child);
      const modelPart = modelLabel ? ` · ${sanitizeTerminalText(modelLabel)}` : '';
      const safeLabel = sanitizeTerminalText(child.label);
      const safeDetail = sanitizeTerminalText(formatSubagentMetricDetail(child));
      lines.push(`    - ${safeLabel} (${safeDetail})${modelPart}`);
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
