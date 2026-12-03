import path from 'node:path';

import type {
  PiComponent,
  PiExtensionContext,
  PiFooterFactory,
  PiReadonlyFooterDataProvider,
  PiTheme,
  PiTui,
} from './pi-types.js';
import type { EnvRecord } from './profile.js';
import type { TaskWorkspaceSnapshot } from './task-workspace.js';
import type { LiveTelemetrySnapshot, LiveTelemetryTracker, RolloverTone } from './telemetry.js';

export const PI_UI_ENV_VAR = 'FARMSLOT_PI_UI' as const;
export const TASK_WIDGET_KEY = 'farmslot-task' as const;
export const DEFAULT_REFRESH_INTERVAL_MS = 250;

const ANSI_ESCAPE_GLOBAL_RE =
  /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|_[^\x07\x1b]*(?:\x07|\x1b\\))/g;

const ANSI_ESCAPE_AT_START_RE =
  /^\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|_[^\x07\x1b]*(?:\x07|\x1b\\))/;

const COMBINING_MARK_RE = /^\p{Mark}$/u;

export function isObservabilityUiEnabled(env: EnvRecord = process.env): boolean {
  const raw = env[PI_UI_ENV_VAR];
  if (!raw) return true;
  const normalized = raw.trim().toLowerCase();
  return (
    normalized !== '0' && normalized !== 'false' && normalized !== 'no' && normalized !== 'off'
  );
}

export function canRenderObservabilityUi(
  ctx: PiExtensionContext,
  env: EnvRecord = process.env,
): boolean {
  if (!ctx.hasUI) return false;
  if (ctx.mode !== undefined && ctx.mode !== 'tui') return false;
  return isObservabilityUiEnabled(env);
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_GLOBAL_RE, '');
}

function isWideCodePoint(codePoint: number): boolean {
  return (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    codePoint === 0x231a ||
    codePoint === 0x231b ||
    (codePoint >= 0x23e9 && codePoint <= 0x23f3) ||
    (codePoint >= 0x23f8 && codePoint <= 0x23fa) ||
    codePoint === 0x26a1 ||
    (codePoint >= 0x2e80 && codePoint <= 0x9fff) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f000 && codePoint <= 0x1faff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  );
}

function codePointDisplayWidth(codePoint: number): number {
  if (
    codePoint <= 0x1f ||
    (codePoint >= 0x7f && codePoint <= 0x9f) ||
    codePoint === 0x200d ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    (codePoint >= 0xe0100 && codePoint <= 0xe01ef)
  ) {
    return 0;
  }
  const ch = String.fromCodePoint(codePoint);
  if (COMBINING_MARK_RE.test(ch)) return 0;
  return isWideCodePoint(codePoint) ? 2 : 1;
}

export function visibleWidth(text: string): number {
  const plain = stripAnsi(text);
  let width = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) {
      width += codePointDisplayWidth(cp);
    }
  }
  return width;
}

export function truncateToWidth(text: string, maxWidth: number, ellipsis = '…'): string {
  if (maxWidth <= 0) return '';
  if (visibleWidth(text) <= maxWidth) return text;

  const ellipsisWidth = visibleWidth(ellipsis);
  if (ellipsisWidth >= maxWidth) {
    // Fit as much of the ellipsis itself as possible without overflowing.
    let out = '';
    let used = 0;
    for (const ch of ellipsis) {
      const cp = ch.codePointAt(0);
      const w = cp !== undefined ? codePointDisplayWidth(cp) : 0;
      if (used + w > maxWidth) break;
      out += ch;
      used += w;
    }
    return out;
  }

  const budget = maxWidth - ellipsisWidth;
  let result = '';
  let used = 0;
  let hasAnsi = false;
  let index = 0;

  while (index < text.length) {
    if (text.charCodeAt(index) === 0x1b) {
      const match = ANSI_ESCAPE_AT_START_RE.exec(text.slice(index));
      if (match) {
        result += match[0];
        hasAnsi = true;
        index += match[0].length;
        continue;
      }
    }

    const cp = text.codePointAt(index);
    if (cp === undefined) break;
    const step = cp > 0xffff ? 2 : 1;
    const ch = text.slice(index, index + step);
    const w = codePointDisplayWidth(cp);

    if (used + w > budget) {
      break;
    }

    result += ch;
    used += w;
    index += step;
  }

  return hasAnsi ? `${result}\x1b[0m${ellipsis}` : `${result}${ellipsis}`;
}

function sanitizeInline(text: string): string {
  return text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
}

export function formatCompactTokens(count: number): string {
  if (!Number.isFinite(count) || count < 0) return '0';
  if (count < 1000) return String(Math.round(count));
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  return `${Math.round(count / 1_000_000)}M`;
}

export function formatDurationSeconds(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0.0s';
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.floor(sec % 60);
  return `${mins}m${String(rem).padStart(2, '0')}s`;
}

export function formatCostUsd(costUsd: number): string {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return '$0.00';
  if (costUsd < 0.01) return `$${costUsd.toFixed(3)}`;
  return `$${costUsd.toFixed(2)}`;
}

export function formatProgressBar(completed: number, total: number, barWidth = 8): string {
  const safeWidth = Math.max(4, barWidth);
  const ratio = total > 0 ? Math.min(1, Math.max(0, completed / total)) : 0;
  const filled = Math.round(ratio * safeWidth);
  return `[${'█'.repeat(filled)}${'░'.repeat(safeWidth - filled)}]`;
}

function applyFg(theme: PiTheme | undefined, token: string, text: string): string {
  if (!text) return '';
  if (theme?.fg) return theme.fg(token, text);
  return text;
}

function applyBold(theme: PiTheme | undefined, text: string): string {
  if (!text) return '';
  if (theme?.bold) return theme.bold(text);
  return text;
}

export function rolloverThemeColor(tone: RolloverTone): 'muted' | 'warning' | 'error' {
  if (tone === 'critical') return 'error';
  if (tone === 'warn') return 'warning';
  return 'muted';
}

function joinLeftRight(left: string, right: string, width: number): string {
  if (width <= 0) return '';
  if (!right) return truncateToWidth(left, width);
  if (!left) return truncateToWidth(right, width);

  const minGap = 2;
  const leftW = visibleWidth(left);
  const rightW = visibleWidth(right);

  if (leftW + minGap + rightW <= width) {
    return `${left}${' '.repeat(width - leftW - rightW)}${right}`;
  }

  const availableForRight = width - leftW - minGap;
  if (availableForRight >= 8) {
    const truncatedRight = truncateToWidth(right, availableForRight);
    const pad = Math.max(minGap, width - leftW - visibleWidth(truncatedRight));
    return truncateToWidth(`${left}${' '.repeat(pad)}${truncatedRight}`, width);
  }

  return truncateToWidth(left, width);
}

function formatTouchedFilesCount(count: number): string {
  return count === 1 ? '+1 file' : `+${count} files`;
}

function formatActiveToolBadge(telemetry: LiveTelemetrySnapshot, theme?: PiTheme): string | null {
  if (telemetry.activeTools.length === 0) return null;
  const primary = telemetry.activeTools[0];
  const extra = telemetry.activeTools.length > 1 ? ` (+${telemetry.activeTools.length - 1})` : '';
  const parts = [`⏳ ${primary.toolName} ${formatDurationSeconds(primary.elapsedMs)}${extra}`];
  if (telemetry.touchedFiles.length > 0) {
    parts.push(formatTouchedFilesCount(telemetry.touchedFiles.length));
  }
  return applyFg(theme, 'accent', parts.join(' · '));
}

function formatThroughputSegment(telemetry: LiveTelemetrySnapshot, theme?: PiTheme): string | null {
  if (telemetry.isStreaming) {
    const parts: string[] = [];
    if (telemetry.liveTokensPerSec !== null) {
      parts.push(`⚡ ${telemetry.liveTokensPerSec.toFixed(1)} tok/s`);
    } else if (telemetry.turnElapsedMs !== null) {
      parts.push(`⚡ ${formatDurationSeconds(telemetry.turnElapsedMs)}`);
    } else {
      parts.push('⚡ streaming');
    }
    if (telemetry.ttftMs !== null) {
      parts.push(`TTFT ${formatDurationSeconds(telemetry.ttftMs)}`);
    }
    return applyFg(theme, 'success', parts.join(' · '));
  }

  if (telemetry.lastTurnTokensPerSec !== null) {
    const parts = [`${telemetry.lastTurnTokensPerSec.toFixed(1)} tok/s`];
    if (telemetry.ttftMs !== null) {
      parts.push(`TTFT ${formatDurationSeconds(telemetry.ttftMs)}`);
    }
    return applyFg(theme, 'muted', parts.join(' · '));
  }

  return null;
}

function formatContextSegment(telemetry: LiveTelemetrySnapshot, theme?: PiTheme): string {
  const { tokens, contextWindow, percent, tone } = telemetry.context;
  const pctLabel = percent !== null ? `${Math.round(percent)}%` : '?';
  let text: string;
  if (tokens !== null && contextWindow !== null && contextWindow > 0) {
    text = `ctx ${pctLabel} (${formatCompactTokens(tokens)}/${formatCompactTokens(contextWindow)})`;
  } else if (contextWindow !== null && contextWindow > 0) {
    text = `ctx ${pctLabel} (${formatCompactTokens(contextWindow)})`;
  } else {
    text = `ctx ${pctLabel}`;
  }
  return applyFg(theme, rolloverThemeColor(tone), text);
}

export interface RenderFooterOptions {
  width: number;
  telemetry: LiveTelemetrySnapshot;
  gitBranch: string | null;
  extensionStatuses: ReadonlyMap<string, string>;
  theme?: PiTheme;
}

export function renderFooterLines(options: RenderFooterOptions): string[] {
  const { width, telemetry, gitBranch, extensionStatuses, theme } = options;
  if (width <= 0) return [];

  // Line 1: Model + branch on left; active tool badge and/or live streaming rate on right.
  const identityParts: string[] = [];
  const modelLabel = telemetry.modelId ?? 'no-model';
  const modelWithThinking =
    telemetry.thinkingLevel && telemetry.thinkingLevel !== 'off'
      ? `${modelLabel} (${telemetry.thinkingLevel})`
      : modelLabel;
  identityParts.push(applyBold(theme, modelWithThinking));
  if (gitBranch) {
    identityParts.push(applyFg(theme, 'dim', `(${sanitizeInline(gitBranch)})`));
  }
  const line1Left = identityParts.join(' ');

  const activityParts: string[] = [];
  const toolBadge = formatActiveToolBadge(telemetry, theme);
  const rateBadge = formatThroughputSegment(telemetry, theme);
  if (toolBadge) activityParts.push(toolBadge);
  if (rateBadge) activityParts.push(rateBadge);
  const line1Right = activityParts.join(applyFg(theme, 'dim', ' · '));

  // Line 2: ctx / cache / cost (+ touched files when no active tool badge) on left; extension statuses on right.
  const sep = applyFg(theme, 'dim', ' · ');
  const metricsParts: string[] = [formatContextSegment(telemetry, theme)];

  if (telemetry.cacheHitPercent !== null) {
    metricsParts.push(applyFg(theme, 'dim', `cache ${Math.round(telemetry.cacheHitPercent)}%`));
  }

  metricsParts.push(applyFg(theme, 'dim', formatCostUsd(telemetry.sessionUsage.costUsd)));

  if (!toolBadge && telemetry.touchedFiles.length > 0) {
    metricsParts.push(
      applyFg(theme, 'muted', formatTouchedFilesCount(telemetry.touchedFiles.length)),
    );
  }

  const line2Left = metricsParts.join(sep);

  const sortedStatuses = Array.from(extensionStatuses.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, value]) => sanitizeInline(value))
    .filter(Boolean);
  const line2Right =
    sortedStatuses.length > 0 ? applyFg(theme, 'dim', sortedStatuses.join(' · ')) : '';

  return [joinLeftRight(line1Left, line1Right, width), joinLeftRight(line2Left, line2Right, width)];
}

export function renderTaskWidgetLines(
  snapshot: TaskWorkspaceSnapshot,
  width: number,
  theme?: PiTheme,
): string[] {
  if (width <= 0) return [];

  const title = sanitizeInline(snapshot.title ?? path.basename(snapshot.taskDir));
  const status = snapshot.signal?.status ?? snapshot.progress?.status;
  const phase = snapshot.activePhase ? sanitizeInline(snapshot.activePhase) : null;
  const metaTags = [status, phase].filter((v): v is string => Boolean(v));
  const metaSuffix = metaTags.length > 0 ? ` [${metaTags.join(' · ')}]` : '';

  const progressText =
    snapshot.totalSteps > 0
      ? `${formatProgressBar(snapshot.completedSteps, snapshot.totalSteps)} ${snapshot.completedSteps}/${snapshot.totalSteps}`
      : 'active';

  const headerLeft = `${applyFg(theme, 'accent', '●')} ${applyBold(theme, title)}${applyFg(theme, 'muted', metaSuffix)}`;
  const headerRight = applyFg(
    theme,
    snapshot.totalSteps > 0 && snapshot.completedSteps >= snapshot.totalSteps
      ? 'success'
      : 'accent',
    progressText,
  );

  const lines: string[] = [joinLeftRight(headerLeft, headerRight, width)];

  if (snapshot.activeStep) {
    const stepPrefix = snapshot.activeStep.number !== null ? `#${snapshot.activeStep.number} ` : '';
    const stepLabel = sanitizeInline(snapshot.activeStep.label);
    lines.push(
      truncateToWidth(`${applyFg(theme, 'muted', 'Next:')} ${stepPrefix}${stepLabel}`, width),
    );
  } else if (snapshot.totalSteps > 0 && snapshot.completedSteps >= snapshot.totalSteps) {
    lines.push(
      truncateToWidth(applyFg(theme, 'success', '✓ All checklist steps completed'), width),
    );
  } else {
    lines.push(truncateToWidth(applyFg(theme, 'muted', 'No checklist steps parsed yet'), width));
  }

  if (snapshot.remainingSteps.length > 1) {
    const nextUp = snapshot.remainingSteps[1];
    lines.push(
      truncateToWidth(
        applyFg(theme, 'dim', `Then: #${nextUp.number} ${sanitizeInline(nextUp.label)}`),
        width,
      ),
    );
  }

  if (snapshot.signal?.reason) {
    const sigTag = snapshot.signal.status ? `${snapshot.signal.status}: ` : '';
    lines.push(
      truncateToWidth(
        applyFg(theme, 'dim', `Signal: ${sigTag}${sanitizeInline(snapshot.signal.reason)}`),
        width,
      ),
    );
  } else if (snapshot.progress?.summary) {
    lines.push(
      truncateToWidth(
        applyFg(theme, 'dim', `Note: ${sanitizeInline(snapshot.progress.summary)}`),
        width,
      ),
    );
  }

  if (snapshot.checklistError && lines.length < 5) {
    lines.push(
      truncateToWidth(
        applyFg(theme, 'warning', `Warning: ${sanitizeInline(snapshot.checklistError)}`),
        width,
      ),
    );
  }

  return lines.slice(0, 5);
}

export function formatStatsSnapshot(
  telemetry: LiveTelemetrySnapshot,
  task: TaskWorkspaceSnapshot | null,
): string {
  const lines: string[] = ['Farmslot Pi Live Stats:'];

  const model = telemetry.modelId ?? 'no-model';
  const state = telemetry.isStreaming
    ? 'streaming'
    : telemetry.activeTools.length > 0
      ? `running ${telemetry.activeTools.map((t) => t.toolName).join(', ')}`
      : 'idle';
  lines.push(`- Model: ${model} | state=${state} | turns=${telemetry.turnCount}`);

  const activeRate = telemetry.isStreaming
    ? telemetry.liveTokensPerSec
    : telemetry.lastTurnTokensPerSec;
  const ratePart =
    activeRate !== null
      ? `${activeRate.toFixed(1)} tok/s (${telemetry.rateIsExact ? 'exact' : 'est'})`
      : 'n/a';
  const ttftPart = telemetry.ttftMs !== null ? formatDurationSeconds(telemetry.ttftMs) : 'n/a';
  const elapsedPart =
    telemetry.turnElapsedMs !== null ? formatDurationSeconds(telemetry.turnElapsedMs) : 'n/a';
  lines.push(`- Throughput: ${ratePart} | TTFT=${ttftPart} | turn=${elapsedPart}`);

  const { tokens, contextWindow, percent, tone } = telemetry.context;
  const ctxSummary =
    tokens !== null && contextWindow !== null
      ? `${percent !== null ? `${Math.round(percent)}%` : '?'} (${formatCompactTokens(tokens)}/${formatCompactTokens(contextWindow)}) [${tone}]`
      : contextWindow !== null
        ? `? (${formatCompactTokens(contextWindow)}) [${tone}]`
        : 'unknown';
  const cacheSummary =
    telemetry.cacheHitPercent !== null ? `${Math.round(telemetry.cacheHitPercent)}%` : 'n/a';
  lines.push(
    `- Context: ${ctxSummary} | cache=${cacheSummary} | cost=${formatCostUsd(telemetry.sessionUsage.costUsd)}`,
  );

  lines.push(
    `- Session tokens: in=${formatCompactTokens(telemetry.sessionUsage.input)} out=${formatCompactTokens(telemetry.sessionUsage.output)} cacheR=${formatCompactTokens(telemetry.sessionUsage.cacheRead)} cacheW=${formatCompactTokens(telemetry.sessionUsage.cacheWrite)}`,
  );

  const activeToolsText =
    telemetry.activeTools.length > 0
      ? telemetry.activeTools
          .map((t) => `${t.toolName}(${formatDurationSeconds(t.elapsedMs)})`)
          .join(', ')
      : 'none';
  lines.push(
    `- Tools: active=${activeToolsText} | completed=${telemetry.completedToolCalls}${telemetry.failedToolCalls > 0 ? ` (${telemetry.failedToolCalls} err)` : ''} | touched=${telemetry.touchedFiles.length} file${telemetry.touchedFiles.length === 1 ? '' : 's'}`,
  );

  if (task) {
    const title = sanitizeInline(task.title ?? path.basename(task.taskDir));
    const progress = task.totalSteps > 0 ? `${task.completedSteps}/${task.totalSteps}` : 'active';
    const next = task.activeStep
      ? ` | next=#${task.activeStep.number ?? '?'} ${sanitizeInline(task.activeStep.label)}`
      : '';
    lines.push(`- Task: ${title} (${progress})${next}`);
  } else {
    lines.push('- Task: none');
  }

  return lines.join('\n');
}

export interface ObservabilityUiControllerOptions {
  tracker: LiveTelemetryTracker;
  getEnv: () => EnvRecord;
  refreshIntervalMs?: number;
}

export class ObservabilityUiController {
  private readonly tracker: LiveTelemetryTracker;
  private readonly getEnv: () => EnvRecord;
  private readonly refreshIntervalMs: number;

  private taskWidgetEnabled = true;
  private footerMounted = false;
  private footerCtx: PiExtensionContext | null = null;
  private activeTui: PiTui | null = null;
  private activeCtx: PiExtensionContext | null = null;
  private latestTaskSnapshot: TaskWorkspaceSnapshot | null = null;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ObservabilityUiControllerOptions) {
    this.tracker = options.tracker;
    this.getEnv = options.getEnv;
    this.refreshIntervalMs = Math.max(50, options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS);
  }

  isTaskWidgetEnabled(): boolean {
    return this.taskWidgetEnabled;
  }

  setTaskWidgetEnabled(
    enabled: boolean,
    ctx: PiExtensionContext,
    snapshot: TaskWorkspaceSnapshot | null,
  ): void {
    this.taskWidgetEnabled = enabled;
    this.updateTaskWidget(ctx, snapshot);
  }

  mountFooterIfEnabled(ctx: PiExtensionContext): void {
    if (!canRenderObservabilityUi(ctx, this.getEnv())) return;
    if (!ctx.ui?.setFooter) return;
    this.activeCtx = ctx;
    if (this.footerMounted && this.footerCtx === ctx) {
      this.requestRender();
      return;
    }

    this.footerMounted = true;
    this.footerCtx = ctx;
    const factory: PiFooterFactory = (
      tui: PiTui,
      theme: PiTheme,
      footerData: PiReadonlyFooterDataProvider,
    ): PiComponent => {
      this.activeTui = tui;
      const unsubscribeBranch = footerData.onBranchChange?.(() => {
        tui.requestRender?.();
      });

      return {
        render: (width: number) => {
          const telemetry = this.tracker.getSnapshot(this.activeCtx ?? ctx);
          return renderFooterLines({
            width,
            telemetry,
            gitBranch: footerData.getGitBranch(),
            extensionStatuses: footerData.getExtensionStatuses(),
            theme,
          });
        },
        invalidate: () => {
          // Footer computes fresh lines on each render pass.
        },
        dispose: () => {
          unsubscribeBranch?.();
          if (this.activeTui === tui) {
            this.activeTui = null;
          }
          this.stopRefreshTimer();
          this.footerMounted = false;
          this.footerCtx = null;
        },
      };
    };

    ctx.ui.setFooter(factory);
  }

  updateTaskWidget(ctx: PiExtensionContext, snapshot: TaskWorkspaceSnapshot | null): void {
    this.latestTaskSnapshot = snapshot;
    if (!canRenderObservabilityUi(ctx, this.getEnv())) return;
    if (!ctx.ui?.setWidget) return;

    this.activeCtx = ctx;
    if (!this.taskWidgetEnabled || !snapshot) {
      ctx.ui.setWidget(TASK_WIDGET_KEY, undefined);
      return;
    }

    const widgetSnapshot = snapshot;
    ctx.ui.setWidget(
      TASK_WIDGET_KEY,
      (_tui: PiTui, theme: PiTheme): PiComponent => ({
        render: (width: number) => renderTaskWidgetLines(widgetSnapshot, width, theme),
        invalidate: () => {
          // Stateless render from captured snapshot.
        },
      }),
      { placement: 'aboveEditor' },
    );
  }

  syncActivityTimer(ctx: PiExtensionContext): void {
    if (!canRenderObservabilityUi(ctx, this.getEnv())) {
      this.stopRefreshTimer();
      return;
    }
    this.activeCtx = ctx;
    if (this.tracker.hasLiveActivity()) {
      this.startRefreshTimer();
    } else {
      this.stopRefreshTimer();
    }
    this.requestRender();
  }

  requestRender(): void {
    this.activeTui?.requestRender?.();
  }

  getLatestTaskSnapshot(): TaskWorkspaceSnapshot | null {
    return this.latestTaskSnapshot;
  }

  dispose(): void {
    this.stopRefreshTimer();
    this.activeTui = null;
    this.activeCtx = null;
    this.footerMounted = false;
    this.footerCtx = null;
  }

  private startRefreshTimer(): void {
    if (this.refreshTimer) return;
    this.refreshTimer = setInterval(() => {
      if (!this.tracker.hasLiveActivity()) {
        this.stopRefreshTimer();
        return;
      }
      this.requestRender();
    }, this.refreshIntervalMs);
    this.refreshTimer.unref?.();
  }

  private stopRefreshTimer(): void {
    if (!this.refreshTimer) return;
    clearInterval(this.refreshTimer);
    this.refreshTimer = null;
  }
}
