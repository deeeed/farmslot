import { html, nothing } from 'lit';

import {
  LOAD_EARLIER_SCREENS,
  nativeCanLoadEarlier,
  nativeHistoryLimitText,
  type NativeHistoryWindowSummary,
} from '@farmslot/protocol/client-cache';

import { getResourceCache } from '../../../resource-cache.js';

import type { NativeSessionViewState } from './native-session-view-state.js';

export function parentTimeline(host: NativeSessionViewState): HTMLElement | null {
  return host.renderRoot?.querySelector<HTMLElement>('.timeline') ?? null;
}

function conversationsOf(host: NativeSessionViewState) {
  return host.fixture?.conversations ?? getResourceCache()?.conversations;
}

const reportTo = (host: NativeSessionViewState) => (error: unknown) => {
  host.error = error instanceof Error ? error.message : String(error);
};

export function loadEarlierHistory(host: NativeSessionViewState): void {
  if (!host.historyTarget) return;
  void conversationsOf(host)?.loadEarlier?.(host.historyTarget).catch(reportTo(host));
}

/** Loads the first page and everything up to what is here, then shows `sequence`; 0 is the start. */
export function loadHistoryFromStart(host: NativeSessionViewState, sequence = 0): void {
  const load = conversationsOf(host)?.loadFromStart;
  if (!host.historyTarget || !load) return;
  host.jumpAfterLoad = { sessionId: host.historyTarget.sessionId, sequence };
  void load(host.historyTarget).catch((error: unknown) => {
    host.jumpAfterLoad = undefined;
    reportTo(host)(error);
  });
}

/** Fills cut messages and request details the live stream was too small to carry. */
export function loadOmittedOutput(host: NativeSessionViewState): void {
  if (!host.historyTarget) return;
  void conversationsOf(host)?.loadOmitted?.(host.historyTarget).catch(reportTo(host));
}

/**
 * Loads the next older page when the reader is near the top of what is loaded. Called on scroll and
 * after each render, so short pages keep loading until there is enough above the reader.
 */
export function loadEarlierNearTop(
  host: NativeSessionViewState,
  window: NativeHistoryWindowSummary | null | undefined,
): void {
  if (!nativeCanLoadEarlier(host.historyObservation.status, window)) return;
  const timeline = parentTimeline(host);
  if (!timeline?.clientHeight) return;
  if (timeline.scrollTop < timeline.clientHeight * LOAD_EARLIER_SCREENS) loadEarlierHistory(host);
}

/** What the top of the loaded history says: loading, a failed page, or where loading stops. */
export function renderHistoryEdge(
  host: NativeSessionViewState,
  window: NativeHistoryWindowSummary | null,
) {
  if (!window) return nothing;
  const { earlierError, loadingEarlier, atCapacity } = window;
  const limit = nativeHistoryLimitText(window);
  return html`<div class="history-loading" role="status" data-testid="native-history-loading">
      ${loadingEarlier ? html`<span>Loading earlier messages…</span>` : nothing}
    </div>
    ${earlierError
      ? html`<p class="history-edge" role="alert" data-testid="native-earlier-history-error">
          Earlier messages did not load: ${earlierError}
          <button @click=${() => loadEarlierHistory(host)}>Retry</button>
        </p>`
      : nothing}
    ${limit
      ? html`<p class="history-edge" data-testid="native-history-limit">
          ${limit}
          ${atCapacity
            ? html`<button
                data-testid="native-jump-to-start"
                ?disabled=${loadingEarlier}
                @click=${() => loadHistoryFromStart(host)}
              >
                Show the start instead
              </button>`
            : nothing}
        </p>`
      : nothing}`;
}

export interface TimelineAnchor {
  sequence: string;
  top: number;
}

/** The rows in view, by the journal sequence each article names, from the top. */
export function captureTimelineAnchors(timeline: HTMLElement | null): TimelineAnchor[] {
  if (typeof timeline?.querySelectorAll !== 'function') return [];
  const edge = timeline.getBoundingClientRect().top;
  const rows = [...timeline.querySelectorAll<HTMLElement>('article[data-sequence]')];
  return rows.flatMap((row) => {
    const box = row.getBoundingClientRect();
    const visible = box.height && box.bottom > edge + 1 && box.top < edge + timeline.clientHeight;
    return visible ? [{ sequence: row.dataset.sequence!, top: box.top - edge }] : [];
  });
}

/** Puts the first anchored row still shown back where the reader saw it. */
export function restoreTimelineAnchor(
  timeline: HTMLElement | null,
  anchors: readonly TimelineAnchor[],
): void {
  if (!timeline) return;
  for (const { sequence, top } of anchors) {
    const box = timeline
      .querySelector<HTMLElement>(`article[data-sequence="${sequence}"]`)
      ?.getBoundingClientRect();
    // Older rows can complete a turn and fold its steps away.
    if (!box?.height) continue;
    const moved = box.top - timeline.getBoundingClientRect().top - top;
    if (Math.abs(moved) >= 0.5) timeline.scrollTop += moved;
    return;
  }
}
