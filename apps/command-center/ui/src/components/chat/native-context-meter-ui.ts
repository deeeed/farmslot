import { html, nothing, type TemplateResult } from 'lit';

import {
  formatNativeSessionAnalyticsDisplay,
  formatSessionAnalyticsPillLabel,
  formatSubagentMetricDetail,
  type NativeSessionAnalytics,
} from '@farmslot/protocol';
import {
  formatContextBreakdownLine,
  type NativeContextFillMetrics,
} from '@farmslot/protocol/client-cache';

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
                ${analytics.subagents.slice(-6).map(
                  (child) =>
                    html`<li class="analytics-subagent-item">
                      <span class="analytics-subagent-label">${child.label}</span>
                      <span class="analytics-subagent-detail"
                        >${formatSubagentMetricDetail(child)}</span
                      >
                    </li>`,
                )}
              </ul>`
            : nothing}
        </div>`
      : nothing}
  `;
}

export function renderContextFillPill(options: {
  metrics: NativeContextFillMetrics | null | undefined;
  analytics?: NativeSessionAnalytics | null;
  open: boolean;
  onToggle: () => void;
}): TemplateResult | typeof nothing {
  const { metrics, analytics, open, onToggle } = options;
  const label = formatSessionAnalyticsPillLabel(metrics, analytics);
  if (!label) return nothing;
  const tone = metrics?.tone ?? 'ok';
  const summary = [
    metrics ? `Context fill: ${metrics.detailLabel}` : null,
    analytics?.compactSummaryLine,
  ]
    .filter(Boolean)
    .join(' · ');
  return html`<button
    type="button"
    class="context-meter-pill"
    data-tone=${tone}
    data-testid="native-context-meter-toggle"
    aria-expanded=${open ? 'true' : 'false'}
    aria-haspopup="dialog"
    aria-label=${`${summary || label}. Click for session analytics and context actions.`}
    title=${summary || label}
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
  canCompact: boolean;
  compactPending?: boolean;
  canNewSessionHere: boolean;
  onClose: () => void;
  onCompact: () => void;
  onNewSessionHere: () => void;
}): TemplateResult | typeof nothing {
  const {
    open,
    metrics,
    analytics,
    canCompact,
    compactPending,
    canNewSessionHere,
    onClose,
    onCompact,
    onNewSessionHere,
  } = options;
  const hasAnalytics = Boolean(analytics?.hasData);
  if (!open || (!metrics && !hasAnalytics)) return nothing;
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
        : 'Session analytics';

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
    </div>
  </aside>`;
}
