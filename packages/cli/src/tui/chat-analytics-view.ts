// chat-analytics-view.ts — compact TUI header analytics segments, live subagent and queued follow-up trays, and `/stats` formatting.

import { type Component, Text, truncateToWidth } from '@earendil-works/pi-tui';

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
import { summarizeNativeQueuedFollowUp } from '@farmslot/protocol/native-session-models/queued-followups';

import { sanitizeTerminalText } from '../commands/chat-model.js';

import {
  canSteerAllTuiQueued,
  resolveTuiQueuedFollowUps,
  type TuiQueuedSource,
} from './chat-queued-followups.js';
import { formatElapsedDuration, formatTokensPerSecond } from './chat-telemetry.js';
import type { ChatSlashAction } from './chat-view-model.js';

const MAX_VISIBLE_TUI_SUBAGENT_ROWS = 5;
const MAX_VISIBLE_TUI_QUEUED_ROWS = 3;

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
 * Format the compact queued follow-ups tray shown above the composer while messages are queued:
 * `3 queued follow-ups · /steer-queued to steer all`, one truncated row each, then `+N more`.
 */
export function formatTuiQueuedFollowUpsTray(
  source: TuiQueuedSource | undefined,
  style: TuiAnalyticsAnsi,
  viewport?: { rows?: number; columns?: number },
): string {
  const items = resolveTuiQueuedFollowUps(source);
  if (items.length === 0) return '';
  // The composer `Text` pads one column each side, so rows get the pane width minus two.
  const maxCols = Math.max(1, (viewport?.columns ?? 120) - 2);
  const maxRows = Math.min(MAX_VISIBLE_TUI_QUEUED_ROWS, resolveTuiTrayMaxRows(viewport?.rows));
  const count = `${items.length} queued follow-up${items.length === 1 ? '' : 's'}`;
  const hint = canSteerAllTuiQueued(source, items) ? ' · /steer-queued to steer all' : '';
  // Truncate by terminal cells: wide characters (CJK, emoji) take two columns each.
  const lines = [style.cyan(truncateToWidth(`${count}${hint}`, maxCols, '…'))];
  for (const item of items.slice(0, maxRows)) {
    const previewCols = Math.max(1, maxCols - 4);
    const preview = sanitizeTerminalText(summarizeNativeQueuedFollowUp(item, previewCols));
    lines.push(`${style.dim('  ↳')} ${truncateToWidth(preview, previewCols, '…')}`);
  }
  // Panes too short for rows keep only the header so the composer stays visible.
  if (maxRows > 0 && items.length > maxRows) {
    lines.push(style.dim(`  +${items.length - maxRows} more`));
  }
  return lines.join('\n');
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

/**
 * Resolve the TUI composer prompt and prepend the queued follow-ups and active subagent trays.
 * `promptLabel` is the bare label; the telemetry tick and resizes re-wrap it with both trays.
 */
export function resolveTuiComposerPrompt(input: {
  questionStep?: { current: number; total: number };
  cardFocusKind?: string;
  hasInteractiveCard?: boolean;
  hasActiveRequest?: boolean;
  notice?: string | null;
  queued?: TuiQueuedSource;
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
}): { promptLabel: string; text: string; footer: string } {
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
    promptLabel: basePrompt,
    text: composeTuiComposerPromptWithSubagents(
      basePrompt,
      input.analytics,
      input.sessionState,
      input.nowMs,
      style,
      input.viewport,
      input.queued,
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

/** Stack the active subagent tray, then the queued follow-ups tray, above the composer prompt label. */
export function composeTuiComposerPromptWithSubagents(
  promptLabel: string,
  analytics: NativeSessionAnalytics | undefined,
  sessionState: NativeSessionInfo['state'] | undefined,
  nowMs: number,
  style: TuiAnalyticsAnsi,
  viewport?: { rows?: number; columns?: number },
  queued?: TuiQueuedSource,
): string {
  // Both trays are sized for the viewport on every call; `TuiComposerPromptText` recalls this on resize.
  // Panes under 14 rows keep only the queued count so the editor keeps its rows.
  if (viewport?.rows !== undefined && viewport.rows < 14) {
    return formatTuiQueuedFollowUpsTray(queued, style, viewport).split('\n')[0]!;
  }
  const trays = [
    formatTuiActiveSubagentsTray(analytics, sessionState, nowMs, style, viewport),
    formatTuiQueuedFollowUpsTray(queued, style, viewport),
  ].filter(Boolean);
  return [...trays, promptLabel].join('\n');
}

/**
 * Composer prompt `Text` that recomposes its trays whenever the pane size changes, so they reflow
 * on resize in every session state, not only while the telemetry tick runs.
 */
export class TuiComposerPromptText extends Text {
  private sizeKey = '';

  /**
   * @param fixedRows Rows that never shrink in the composer layout (header, editor). Under 14 rows
   * the count yields its row to them so the editor's active draft line stays on screen.
   * @param clippableRows Trailing fixed rows the pane may clip without hiding the draft (the
   * editor's bottom border while no autocomplete menu renders below it).
   */
  constructor(
    private readonly viewport: { rows: number },
    private readonly compose: () => string | undefined,
    private readonly fixedRows: () => readonly Component[] = () => [],
    private readonly clippableRows: () => number = () => 0,
  ) {
    super('', 1, 0);
  }

  /** Recompose for the current state and viewport; a no-op until the first full render. */
  refresh(): void {
    const text = this.compose();
    if (text !== undefined) this.setText(text);
  }

  override render(width: number): readonly string[] {
    const sizeKey = `${width}x${this.viewport.rows}`;
    if (sizeKey !== this.sizeKey) {
      this.sizeKey = sizeKey;
      this.refresh();
    }
    const lines = super.render(width);
    const { rows } = this.viewport;
    if (rows >= 14 || lines.length === 0) return lines;
    // One transcript row (its minSize) plus the footer, shown from 13 rows, also stay on screen.
    let reserved = 1 + (rows >= 13 ? 1 : 0) + lines.length;
    for (const component of this.fixedRows()) reserved += component.render(width).length;
    return reserved - this.clippableRows() > rows ? [] : lines;
  }
}

/** Format the `/model` notice: runner/model, effort, mode, approval and up to 6 catalog models. */
export function formatTuiModelNotice(live: NativeSessionInfo, models: readonly string[]): string {
  const effectiveModel = live.observedModel ?? live.model ?? 'default';
  const requestedNote =
    live.observedModel && live.model && live.observedModel !== live.model
      ? ` (requested: ${live.model})`
      : '';
  const meta = [
    `${live.runner}/${effectiveModel}${requestedNote}`,
    ...(live.effort ? [`effort:${live.effort}`] : []),
    `mode:${live.mode}`,
    ...(live.approvalMode ? [`approval:${live.approvalMode}`] : []),
  ];
  const preview = models.slice(0, 6).join(', ');
  const availableNote =
    models.length > 0
      ? ` · available: ${preview}${models.length > 6 ? `, +${models.length - 6} more` : ''}`
      : '';
  return `Model: ${meta.join(' · ')}${availableNote} · switch via \`farmslot chat new --runner ${live.runner} --model <id>\``;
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
  '/steer-queued': { kind: 'steer-queued' },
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
  '/voice': { kind: 'voice' },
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
