import { html, nothing, type TemplateResult } from 'lit';

import {
  formatInlineLiveSessionCost,
  type NativeSessionAnalytics,
  type NativeSessionInfo,
} from '@farmslot/protocol';
import type {
  NativeContextFillMetrics,
  NativeHistoryWindowSummary,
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

/** Render the paired inline live session cost pill and context-fill pill without duplicating cost. */
export function renderHeaderTelemetryPills(options: {
  session?: Pick<NativeSessionInfo, 'model' | 'observedModel' | 'liveUsage'>;
  metrics?: NativeContextFillMetrics | null;
  analytics?: NativeSessionAnalytics | null;
  historyWindow?: NativeHistoryWindowSummary | null;
  open: boolean;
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
        onToggle: options.onToggle,
      })
    : nothing;
  return html`${costPill}${contextPill}`;
}
