import { html, nothing } from 'lit';

import {
  type AnalyticsOpsCard,
  analyticsOpsCards,
  type AnalyticsOpsDimensionKey,
  analyticsOpsFilterRows,
  type AnalyticsOpsFilters,
  type AnalyticsQueryResult,
} from '@farmslot/protocol';

// Pipeline-ops tab: step bottlenecks, failures, CI, review loops, nudges and per-run tokens.

export interface OpsViewContext {
  result: AnalyticsQueryResult;
  filters: AnalyticsOpsFilters;
  loading: boolean;
  hasActiveFilters: boolean;
  onToggle: (key: AnalyticsOpsDimensionKey, value: string) => void;
  onClear: () => void;
}

function renderFilters({ result, filters, onToggle, onClear, hasActiveFilters }: OpsViewContext) {
  return html`<div class="filters">
    ${hasActiveFilters
      ? html`<div>
          <button data-action="clear-filters" @click=${onClear}>Clear filters</button>
        </div>`
      : nothing}
    ${analyticsOpsFilterRows(result.dimensions, filters).map(
      ({ key, label, active, options }) =>
        html`<div class="filter-row">
          <span class="dim-label">${label}</span>
          <div class="pills">
            <button class="pill ${active ? '' : 'active'}" @click=${() => onToggle(key, '')}>
              All
            </button>
            ${options.map(
              (o) =>
                html`<button
                  class="pill ${active === o ? 'active' : ''}"
                  data-filter=${key}
                  @click=${() => onToggle(key, o)}
                >
                  ${o}
                </button>`,
            )}
          </div>
        </div>`,
    )}
  </div>`;
}

function renderCard(card: AnalyticsOpsCard) {
  if (card.kind === 'bars')
    return html`<div class="card">
      <h3>${card.title}</h3>
      ${card.bars.map(
        (b) =>
          html`<div class="bar-row">
            <span class="bar-label">${b.label}</span>
            <div class="bar-track">
              <div class="bar-fill p90" style="width:${b.p90 * 100}%"></div>
              <div class="bar-fill" style="width:${b.p50 * 100}%"></div>
            </div>
            <span class="bar-stat">${b.text}</span>
          </div>`,
      )}
    </div>`;
  return html`<div class="card">
    <h3>${card.title}</h3>
    ${card.summary
      ? html`<div class="stat-line">
          ${card.summary.map(
            (s, i) =>
              html`${i ? ' · ' : ''}${s.label}${s.value
                ? html` <span class="muted">${s.value}</span>`
                : nothing}`,
          )}
        </div>`
      : nothing}
    ${card.subtitle ? html`<h3>${card.subtitle}</h3>` : nothing}
    ${card.counts.length === 0 && card.empty
      ? html`<span class="muted">${card.empty}</span>`
      : html`<div class="kv">
          ${card.counts.map(
            (c) =>
              html`<span class="chip ${card.tone ?? ''}"
                >${c.label}<span class="v">${c.value}</span></span
              >`,
          )}
        </div>`}
  </div>`;
}

export function renderOpsView(context: OpsViewContext) {
  const r = context.result;
  return html`<section data-analytics-view="ops">
    ${renderFilters(context)}
    <div class="stat-line">
      <strong>${r.matchedRuns}</strong> / ${r.scannedRuns} runs read for this range ·
      <span class="muted">status</span> ${Object.entries(r.byStatus)
        .map(([k, v]) => `${k}=${v}`)
        .join('  ')}${r.parseFailures > 0
        ? html` · <span class="muted">${r.parseFailures} unreadable</span>`
        : nothing}
    </div>
    ${r.matchedRuns === 0
      ? html`<div class="empty">
          No runs match these filters.
          ${context.hasActiveFilters
            ? 'Clear filters to widen the view.'
            : 'Try "Backfill from runs" to seed the sink from current runs.'}
        </div>`
      : html`<div class="grid ${context.loading ? 'reloading' : ''}">
          ${analyticsOpsCards(r).map(renderCard)}
        </div>`}
  </section>`;
}
