import { html, nothing, type TemplateResult } from 'lit';

import {
  formatContextBreakdownLine,
  type NativeContextFillMetrics,
} from '@farmslot/protocol/client-cache';

export function renderContextFillPill(options: {
  metrics: NativeContextFillMetrics | null | undefined;
  open: boolean;
  onToggle: () => void;
}): TemplateResult | typeof nothing {
  const { metrics, open, onToggle } = options;
  if (!metrics) return nothing;
  return html`<button
    type="button"
    class="context-meter-pill"
    data-tone=${metrics.tone}
    data-testid="native-context-meter-toggle"
    aria-expanded=${open ? 'true' : 'false'}
    aria-haspopup="dialog"
    aria-label=${`Context fill: ${metrics.detailLabel}. Click for context actions.`}
    title=${`Context window: ${metrics.detailLabel}`}
    @click=${onToggle}
  >
    <span class="context-meter-bar" aria-hidden="true">
      <span class="context-meter-fill" style=${`width:${metrics.fillPercent}%`}></span>
    </span>
    <span class="context-meter-label">${metrics.compactLabel}</span>
  </button>`;
}

export function renderContextFillPopover(options: {
  open: boolean;
  metrics: NativeContextFillMetrics | null | undefined;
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
    canCompact,
    compactPending,
    canNewSessionHere,
    onClose,
    onCompact,
    onNewSessionHere,
  } = options;
  if (!open || !metrics) return nothing;
  const breakdownLine = formatContextBreakdownLine(metrics.breakdown);
  const advice =
    metrics.tone === 'critical'
      ? 'Context is nearly full. Summarize handoff or start a fresh session here.'
      : metrics.tone === 'warn'
        ? 'Context is filling up. Summarize handoff or start a fresh session before long edits.'
        : undefined;

  return html`<aside
    class="context-popover"
    role="dialog"
    aria-label="Context window usage"
    data-tone=${metrics.tone}
    data-testid="native-context-meter-popover"
  >
    <div class="context-popover-header">
      <div class="context-popover-title-row">
        <strong class="context-popover-title">Context window</strong>
        <span class="context-popover-source"
          >${metrics.source === 'reported' ? 'Reported' : 'Estimated'}</span
        >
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
    <div class="context-popover-track" aria-hidden="true">
      <div class="context-popover-fill" style=${`width:${metrics.fillPercent}%`}></div>
    </div>
    <div class="context-popover-detail" data-testid="native-context-meter-detail">
      ${metrics.detailLabel}
    </div>
    ${breakdownLine
      ? html`<div class="context-popover-breakdown" data-testid="native-context-meter-breakdown">
          ${breakdownLine}
        </div>`
      : nothing}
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
