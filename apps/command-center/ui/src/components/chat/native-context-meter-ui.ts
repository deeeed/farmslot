import { html, nothing, type TemplateResult } from 'lit';

import type { NativeSessionAnalytics } from '@farmslot/protocol';
import {
  formatContextBreakdownLine,
  formatContextTokens,
  type NativeContextFillMetrics,
  type NativeHistoryWindowSummary,
} from '@farmslot/protocol/client-cache';
import {
  formatNativeSessionAnalyticsDisplay,
  formatSessionAnalyticsPillLabel,
  formatSubagentMetricDetail,
  formatSubagentModelLabel,
} from '@farmslot/protocol/native-session-models/session-analytics-format';

function formatInspectorCompactionTimestamp(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return undefined;
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatInspectorCompactionValue(
  analytics: NativeSessionAnalytics | null | undefined,
): string {
  const count = analytics?.compactionCount ?? 0;
  if (count <= 0) return '0';
  const parts = [String(count)];
  const reclaimed = analytics?.compactionTokensReclaimed ?? analytics?.totalTokensReclaimed ?? 0;
  if (reclaimed > 0) {
    parts.push(`${formatContextTokens(reclaimed)} reclaimed`);
  }
  const latestAt = formatInspectorCompactionTimestamp(analytics?.latestCompaction?.at);
  if (latestAt) parts.push(`last ${latestAt}`);
  return parts.join(' · ');
}

function formatInspectorHistoryValue(historyWindow: NativeHistoryWindowSummary): string {
  if (historyWindow.windowed && historyWindow.earliestLoadedSequence !== undefined) {
    return `showing from #${historyWindow.earliestLoadedSequence} of ${historyWindow.totalEvents}`;
  }
  return 'full history loaded';
}

function renderLifetimeStatsSection(
  analytics: NativeSessionAnalytics | null | undefined,
  historyWindow: NativeHistoryWindowSummary | null | undefined,
): TemplateResult | typeof nothing {
  if (!analytics && !historyWindow) return nothing;
  const totalTurns = analytics?.totalTurns ?? 0;
  const userMessages = analytics?.totalUserMessages ?? 0;
  const assistantMessages = analytics?.totalAssistantMessages ?? 0;
  return html`<div class="analytics-section" data-testid="native-analytics-lifetime">
    <div class="analytics-section-heading">Lifetime lane stats</div>
    <dl class="analytics-lifetime-grid">
      <div class="analytics-lifetime-row">
        <dt>Total turns</dt>
        <dd data-testid="native-inspector-total-turns">${totalTurns}</dd>
      </div>
      <div class="analytics-lifetime-row">
        <dt>Total compactions</dt>
        <dd data-testid="native-inspector-total-compactions">
          ${formatInspectorCompactionValue(analytics)}
        </dd>
      </div>
      <div class="analytics-lifetime-row">
        <dt>Messages</dt>
        <dd data-testid="native-inspector-messages">
          ${`${userMessages} user · ${assistantMessages} assistant`}
        </dd>
      </div>
      ${historyWindow
        ? html`<div class="analytics-lifetime-row">
            <dt>History loaded</dt>
            <dd data-testid="native-inspector-history">
              ${formatInspectorHistoryValue(historyWindow)}
            </dd>
          </div>`
        : nothing}
    </dl>
  </div>`;
}

function renderAnalyticsSections(analytics: NativeSessionAnalytics): TemplateResult {
  const view = formatNativeSessionAnalyticsDisplay(analytics);
  const showCostRow =
    analytics.costSource !== 'unavailable' || analytics.cacheHitRatePercent !== undefined;
  return html`
    ${showCostRow
      ? html`<div class="analytics-section" data-testid="native-analytics-cost">
          <div class="analytics-row">
            <span class="analytics-cost-value">${view.costText}</span>
            <span class="context-popover-source">${view.costSourceLabel}</span>
            ${analytics.cacheHitRatePercent !== undefined
              ? html`<span
                  class="analytics-cache-pill"
                  data-tone=${analytics.cacheEfficiencyTone ?? 'fair'}
                  data-testid="native-analytics-cache"
                >
                  ${analytics.compactCacheLabel}
                </span>`
              : nothing}
          </div>
        </div>`
      : nothing}
    ${view.tokenItems.length
      ? html`<div class="analytics-section" data-testid="native-analytics-tokens">
          <div class="analytics-token-grid">
            ${view.tokenItems.map(
              (item) =>
                html`<span class="analytics-token-item"
                  >${item.label} <strong>${item.value}</strong></span
                >`,
            )}
          </div>
        </div>`
      : nothing}
    ${view.compactionText
      ? html`<div class="analytics-section" data-testid="native-analytics-compactions">
          <div class="analytics-row">
            <strong>Compactions</strong>
            <span>${view.compactionText}</span>
          </div>
        </div>`
      : nothing}
    ${view.subagentHeading
      ? html`<div class="analytics-section" data-testid="native-analytics-subagents">
          <div class="analytics-row">
            <strong>${view.subagentHeading}</strong>
            ${view.subagentUsageNote
              ? html`<span class="analytics-muted">${view.subagentUsageNote}</span>`
              : nothing}
          </div>
          ${analytics.subagents.length
            ? html`<ul class="analytics-subagent-list">
                ${analytics.subagents.slice(-6).map((child) => {
                  const modelLabel = formatSubagentModelLabel(child);
                  const detail = formatSubagentMetricDetail(child);
                  return html`<li class="analytics-subagent-item">
                    <span class="analytics-subagent-label"
                      >${child.label}${modelLabel
                        ? html` <span class="analytics-muted">· ${modelLabel}</span>`
                        : nothing}</span
                    >
                    <span class="analytics-subagent-detail">${detail}</span>
                  </li>`;
                })}
              </ul>`
            : nothing}
        </div>`
      : nothing}
  `;
}

export function renderContextFillPill(options: {
  metrics: NativeContextFillMetrics | null | undefined;
  analytics?: NativeSessionAnalytics | null;
  historyWindow?: NativeHistoryWindowSummary | null;
  open: boolean;
  hideCost?: boolean;
  hideSubagentLabel?: boolean;
  onToggle: () => void;
}): TemplateResult | typeof nothing {
  const { metrics, analytics, historyWindow, open, hideCost, hideSubagentLabel, onToggle } =
    options;
  const baseLabel = formatSessionAnalyticsPillLabel(metrics, analytics, { includeCost: !hideCost });
  const hasInspectorStats =
    Boolean(
      analytics &&
      (analytics.totalTurns > 0 ||
        analytics.compactionCount > 0 ||
        analytics.totalUserMessages > 0 ||
        analytics.totalAssistantMessages > 0),
    ) || Boolean(historyWindow?.windowed);
  // Keep main header chrome clean: never put raw turn/compaction counters in the top bar when
  // no context fill or token/cost telemetry exists yet — show a compact on-demand inspector button.
  const hasPrimaryTelemetry = Boolean(
    metrics ||
    (analytics &&
      (analytics.totalTokens > 0 ||
        (!hideCost && analytics.compactCostLabel) ||
        (!hideSubagentLabel && analytics.compactSubagentLabel))),
  );
  const label = hasPrimaryTelemetry ? baseLabel : hasInspectorStats ? 'Stats' : undefined;
  if (!label) return nothing;
  const tone = metrics?.tone ?? 'ok';
  const summaryLine =
    hideSubagentLabel && analytics?.compactSubagentLabel
      ? analytics.compactSummaryLine
          ?.split(' · ')
          .filter((part) => part !== analytics.compactSubagentLabel)
          .join(' · ')
      : analytics?.compactSummaryLine;
  const summary = [metrics ? `Context fill: ${metrics.detailLabel}` : null, summaryLine]
    .filter(Boolean)
    .join(' · ');
  return html`<button
    type="button"
    class="context-meter-pill"
    data-tone=${tone}
    data-testid="native-context-meter-toggle"
    aria-expanded=${open ? 'true' : 'false'}
    aria-haspopup="dialog"
    aria-label=${`${summary || 'Session inspector'}. Click for session analytics and context actions.`}
    title=${summary || 'Session inspector'}
    @click=${onToggle}
  >
    ${metrics
      ? html`<span class="context-meter-bar" aria-hidden="true">
          <span class="context-meter-fill" style=${`width:${metrics.fillPercent}%`}></span>
        </span>`
      : nothing}
    <span class="context-meter-label">${label}</span>
  </button>`;
}

export function renderContextFillPopover(options: {
  open: boolean;
  metrics: NativeContextFillMetrics | null | undefined;
  analytics?: NativeSessionAnalytics | null;
  historyWindow?: NativeHistoryWindowSummary | null;
  canCompact: boolean;
  compactPending?: boolean;
  canNewSessionHere: boolean;
  onClose: () => void;
  onCompact: () => void;
  onNewSessionHere: () => void;
  rollover?: TemplateResult | typeof nothing;
}): TemplateResult | typeof nothing {
  const {
    open,
    metrics,
    analytics,
    historyWindow,
    canCompact,
    compactPending,
    canNewSessionHere,
    onClose,
    onCompact,
    onNewSessionHere,
  } = options;
  const hasAnalytics = Boolean(analytics?.hasData);
  const hasHistory = Boolean(historyWindow);
  if (!open || (!metrics && !hasAnalytics && !hasHistory)) return nothing;
  const breakdownLine = formatContextBreakdownLine(metrics?.breakdown);
  const advice =
    metrics?.tone === 'critical'
      ? 'Context is nearly full. Summarize handoff or start a fresh session here.'
      : metrics?.tone === 'warn'
        ? 'Context is filling up. Summarize handoff or start a fresh session before long edits.'
        : undefined;
  const title =
    metrics && hasAnalytics
      ? 'Context & session analytics'
      : metrics
        ? 'Context window'
        : 'Session inspector';

  return html`<aside
    class="context-popover"
    role="dialog"
    aria-label="Context and session analytics"
    data-tone=${metrics?.tone ?? 'ok'}
    data-testid="native-context-meter-popover"
  >
    <div class="context-popover-header">
      <div class="context-popover-title-row">
        <strong class="context-popover-title">${title}</strong>
        ${metrics
          ? html`<span class="context-popover-source"
              >${metrics.source === 'reported' ? 'Reported' : 'Estimated'}</span
            >`
          : nothing}
      </div>
      <button
        type="button"
        class="context-popover-close"
        data-testid="native-context-meter-close"
        @click=${onClose}
      >
        Close
      </button>
    </div>
    ${renderLifetimeStatsSection(analytics, historyWindow)}
    ${metrics
      ? html`<div class="context-popover-track" aria-hidden="true">
            <div class="context-popover-fill" style=${`width:${metrics.fillPercent}%`}></div>
          </div>
          <div class="context-popover-detail" data-testid="native-context-meter-detail">
            ${metrics.detailLabel}
          </div>
          ${breakdownLine
            ? html`<div
                class="context-popover-breakdown"
                data-testid="native-context-meter-breakdown"
              >
                ${breakdownLine}
              </div>`
            : nothing}`
      : nothing}
    ${analytics && hasAnalytics ? renderAnalyticsSections(analytics) : nothing}
    ${advice ? html`<p class="context-popover-hint">${advice}</p>` : nothing}
    <div class="context-popover-actions">
      <button
        type="button"
        class="primary"
        title="Sends the /compact handoff summary prompt to this conversation"
        data-testid="native-context-compact"
        ?disabled=${!canCompact || Boolean(compactPending)}
        @click=${onCompact}
      >
        ${compactPending ? 'Sending summary…' : 'Compact summary'}
      </button>
      ${canNewSessionHere
        ? html`<button
            type="button"
            data-testid="native-context-new-session"
            @click=${onNewSessionHere}
          >
            New session here
          </button>`
        : nothing}
      ${options.rollover ?? nothing}
    </div>
  </aside>`;
}
