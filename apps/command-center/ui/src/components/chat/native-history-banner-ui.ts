import { html, nothing, type TemplateResult } from 'lit';

import type { NativeHistoryWindowSummary } from '@farmslot/protocol/client-cache';

export interface EarlierHistoryBannerOptions {
  historyWindow?: NativeHistoryWindowSummary | null;
  onLoadEarlier: () => void;
  onJumpToStart: () => void;
}

/** Quiet inline top-of-timeline banner shown whenever earlier session events remain unloaded. */
export function renderEarlierHistoryBanner(
  options: EarlierHistoryBannerOptions,
): TemplateResult | typeof nothing {
  const { historyWindow, onLoadEarlier, onJumpToStart } = options;
  if (!historyWindow?.windowed || historyWindow.earliestLoadedSequence === undefined) {
    return nothing;
  }
  const { earliestLoadedSequence, totalEvents, loadingEarlier, earlierError } = historyWindow;
  const label = loadingEarlier
    ? 'Loading earlier history…'
    : `Showing recent history (from event #${earliestLoadedSequence} of ${totalEvents})`;
  return html`<div
    class="earlier-history-banner"
    data-testid="native-earlier-history-banner"
    role="status"
  >
    <span class="earlier-history-label">${label}</span>
    ${earlierError
      ? html`<span class="earlier-history-error" data-testid="native-earlier-history-error"
          >${earlierError}</span
        >`
      : nothing}
    <span class="earlier-history-actions">
      <button
        type="button"
        class="earlier-history-btn"
        data-testid="native-load-earlier"
        ?disabled=${loadingEarlier}
        @click=${onLoadEarlier}
      >
        Load earlier
      </button>
      <button
        type="button"
        class="earlier-history-btn"
        data-testid="native-jump-to-start"
        ?disabled=${loadingEarlier}
        @click=${onJumpToStart}
      >
        Jump to start
      </button>
    </span>
  </div>`;
}
