import { html, nothing, type TemplateResult } from 'lit';

import {
  formatInlineLiveSessionCost,
  type NativeSessionAnalytics,
  type NativeSessionInfo,
} from '@farmslot/protocol';
import {
  formatContextTokens,
  type NativeContextFillMetrics,
  type NativeHistoryWindowSummary,
} from '@farmslot/protocol/client-cache';

import { renderContextFillPill } from './native-context-meter-ui.js';

export interface RenderSessionCostPillOptions {
  session?: Pick<NativeSessionInfo, 'model' | 'observedModel' | 'liveUsage'>;
  analytics?: NativeSessionAnalytics | null;
  open?: boolean;
  onToggle?: () => void;
}

/**
 * Render the compact inline live session cost badge in the Command Center chat header.
 * Shows exact reported USD (`$0.42`) or reference-rate estimate (`~$0.42`) and hides
 * cleanly for local-free or unavailable sessions.
 */
export function renderSessionCostPill(
  options: RenderSessionCostPillOptions,
): TemplateResult | typeof nothing {
  const cost = formatInlineLiveSessionCost({
    analytics: options.analytics,
    liveUsage: options.session?.liveUsage,
    model: options.session?.observedModel ?? options.session?.model,
  });
  if (!cost) return nothing;
  if (options.onToggle) {
    return html`<button
      type="button"
      class="session-cost-pill"
      data-testid="native-session-cost"
      data-cost-source=${cost.costSource}
      aria-expanded=${options.open ? 'true' : 'false'}
      aria-haspopup="dialog"
      aria-label=${`${cost.description}. Click for session analytics.`}
      title=${cost.description}
      @click=${options.onToggle}
    >
      ${cost.label}
    </button>`;
  }
  return html`<span
    class="session-cost-pill"
    data-testid="native-session-cost"
    data-cost-source=${cost.costSource}
    aria-label=${cost.description}
    title=${cost.description}
    >${cost.label}</span
  >`;
}

function sessionTokenTotal(
  session: Pick<NativeSessionInfo, 'liveUsage'>,
  analytics: NativeSessionAnalytics | null | undefined,
): number {
  if (analytics && analytics.totalTokens > 0) return analytics.totalTokens;
  const usage = session.liveUsage;
  if (!usage?.available) return 0;
  // Producers report totalTokens; cached input may already be inside inputTokens.
  if (typeof usage.totalTokens === 'number') return usage.totalTokens;
  return (
    (usage.inputTokens ?? 0) +
    (usage.outputTokens ?? 0) +
    (usage.cacheReadTokens ?? 0) +
    (usage.cacheWriteTokens ?? 0)
  );
}

/**
 * Session cost line for the session details area. Uses the same cost resolution as the header
 * pill; when no priced usage exists it shows token totals and says the cost is unavailable.
 */
export function renderSessionCostDetail(options: {
  session: Pick<NativeSessionInfo, 'model' | 'observedModel' | 'liveUsage'>;
  analytics?: NativeSessionAnalytics | null;
}): TemplateResult {
  const { session, analytics } = options;
  const cost = formatInlineLiveSessionCost({
    analytics,
    liveUsage: session.liveUsage,
    model: session.observedModel ?? session.model,
  });
  const localFree =
    analytics?.costSource === 'local-free' || session.liveUsage?.costSource === 'local-free';
  const costText = cost
    ? `${cost.label}${cost.estimated ? ' est.' : ''}`
    : localFree
      ? '$0.00 local'
      : 'unavailable';
  const tokens = sessionTokenTotal(session, analytics);
  const tokenText = tokens > 0 ? ` · ${formatContextTokens(tokens)} tokens` : '';
  return html`<span
    class="session-cost-detail"
    data-testid="native-session-cost-detail"
    data-cost-source=${cost?.costSource ?? (localFree ? 'local-free' : 'unavailable')}
    title=${cost?.description ?? (localFree ? 'Local model, no cost' : 'Cost unavailable')}
    >Cost ${costText}${tokenText}</span
  >`;
}

/** Render the paired inline live session cost pill and context-fill pill without duplicating cost. */
export function renderHeaderTelemetryPills(options: {
  session?: Pick<NativeSessionInfo, 'model' | 'observedModel' | 'liveUsage'>;
  metrics?: NativeContextFillMetrics | null;
  analytics?: NativeSessionAnalytics | null;
  historyWindow?: NativeHistoryWindowSummary | null;
  open: boolean;
  /** Set when a separate subagents pill is rendered so the count shows once. */
  hideSubagentLabel?: boolean;
  onToggle?: () => void;
}): TemplateResult | typeof nothing {
  if (!options.session) return nothing;
  const costPill = renderSessionCostPill({
    session: options.session,
    analytics: options.analytics,
    open: options.open,
    onToggle: options.onToggle,
  });
  const contextPill = options.onToggle
    ? renderContextFillPill({
        metrics: options.metrics,
        analytics: options.analytics,
        historyWindow: options.historyWindow,
        open: options.open,
        hideCost: true,
        hideSubagentLabel: options.hideSubagentLabel,
        onToggle: options.onToggle,
      })
    : nothing;
  return html`${costPill}${contextPill}`;
}
