import { html, nothing } from 'lit';

import type { AnalyticsQueryResult, DurationStats } from '@farmslot/protocol';

import { formatTokenCount } from '../../utils/review-gate-display.js';

// Pipeline-ops tab: step bottlenecks, failures, CI, review loops, nudges and per-run tokens.

function fmtMs(ms: number | null): string {
  if (ms == null) return '—';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
}

/** Ops-only dimension filters, in display order. `key` is both the query param and hash key. */
export const OPS_DIMENSIONS = [
  { key: 'host', label: 'Host', dim: 'hosts' },
  { key: 'flowType', label: 'Flow', dim: 'flowTypes' },
  { key: 'runner', label: 'Runner', dim: 'runners' },
  { key: 'model', label: 'Model', dim: 'models' },
] as const satisfies ReadonlyArray<{
  key: string;
  label: string;
  dim: keyof AnalyticsQueryResult['dimensions'];
}>;

export type OpsDimensionKey = (typeof OPS_DIMENSIONS)[number]['key'];

export interface OpsViewContext {
  result: AnalyticsQueryResult;
  filters: Partial<Record<OpsDimensionKey, string>>;
  loading: boolean;
  hasActiveFilters: boolean;
  onToggle: (key: OpsDimensionKey, value: string) => void;
  onClear: () => void;
}

function renderFilters({ result, filters, onToggle, onClear, hasActiveFilters }: OpsViewContext) {
  return html`<div class="filters">
    ${hasActiveFilters
      ? html`<div>
          <button data-action="clear-filters" @click=${onClear}>Clear filters</button>
        </div>`
      : nothing}
    ${OPS_DIMENSIONS.map((d) => {
      const active = filters[d.key];
      // A selection outside the records read for this range stays visible and clearable.
      const options = [
        ...new Set([...result.dimensions[d.dim], ...(active ? [active] : [])]),
      ].sort();
      if (options.length === 0) return nothing;
      return html`<div class="filter-row">
        <span class="dim-label">${d.label}</span>
        <div class="pills">
          <button class="pill ${active ? '' : 'active'}" @click=${() => onToggle(d.key, '')}>
            All
          </button>
          ${options.map(
            (o) =>
              html`<button
                class="pill ${active === o ? 'active' : ''}"
                data-filter=${d.key}
                @click=${() => onToggle(d.key, o)}
              >
                ${o}
              </button>`,
          )}
        </div>
      </div>`;
    })}
  </div>`;
}

function renderBars(title: string, entries: Array<{ label: string; stats: DurationStats }>) {
  const max = entries.reduce((m, e) => Math.max(m, e.stats.p90 ?? e.stats.p50 ?? 0), 1);
  return html`<div class="card">
    <h3>${title}</h3>
    ${entries.map((e) => {
      const p50 = e.stats.p50 ?? 0;
      const p90 = e.stats.p90 ?? p50;
      return html`<div class="bar-row">
        <span class="bar-label">${e.label}</span>
        <div class="bar-track">
          <div class="bar-fill p90" style="width:${(p90 / max) * 100}%"></div>
          <div class="bar-fill" style="width:${(p50 / max) * 100}%"></div>
        </div>
        <span class="bar-stat"
          >${fmtMs(e.stats.p50)} / ${fmtMs(e.stats.p90)} / ${fmtMs(e.stats.max)} ·
          n=${e.stats.n}</span
        >
      </div>`;
    })}
  </div>`;
}

function renderCounts(title: string, counts: Record<string, number>, fail = false) {
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  return html`<div class="card">
    <h3>${title}</h3>
    ${entries.length === 0
      ? html`<span class="muted">none</span>`
      : html`<div class="kv">
          ${entries.map(
            ([k, v]) =>
              html`<span class="chip ${fail ? 'fail' : ''}">${k}<span class="v">${v}</span></span>`,
          )}
        </div>`}
  </div>`;
}

/** Per-run token distribution and totals by model. Dollar views live on the Cost tab. */
function renderTokens(r: AnalyticsQueryResult) {
  const byModel = Object.entries(r.tokensByModel).sort((a, b) => b[1] - a[1]);
  return html`<div class="card">
    <h3>Tokens (per-run total)</h3>
    ${r.tokens.n === 0
      ? html`<span class="muted">no usage captured</span>`
      : html`<div class="stat-line">
            p50 <span class="muted">${formatTokenCount(r.tokens.p50 ?? 0)}</span> · p90
            <span class="muted">${formatTokenCount(r.tokens.p90 ?? 0)}</span> · max
            <span class="muted">${formatTokenCount(r.tokens.max ?? 0)}</span> · n=${r.tokens.n}
          </div>
          <h3>Total tokens by model</h3>
          <div class="kv">
            ${byModel.map(
              ([k, v]) =>
                html`<span class="chip">${k}<span class="v">${formatTokenCount(v)}</span></span>`,
            )}
          </div>`}
  </div>`;
}

function renderNudges(r: AnalyticsQueryResult) {
  return html`<div class="card">
    <h3>Nudges (human babysitting)</h3>
    <div class="stat-line">
      avg <span class="muted">${r.nudges.avg}</span> · zero-nudge
      <span class="muted">${Math.round(r.nudges.zeroRate * 100)}%</span>
    </div>
    <div class="kv">
      ${Object.entries(r.nudges.byModel)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => html`<span class="chip">${k}<span class="v">${v}</span></span>`)}
    </div>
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
          ${renderBars(
            'Step bottlenecks (p50 / p90 / max)',
            r.bottleneck.map((b) => ({ label: b.step, stats: b.stats })),
          )}
          ${renderBars('Wall vs idle (waiting)', [
            { label: 'wall', stats: r.wall },
            { label: 'idle', stats: r.idle },
          ])}
          ${renderCounts('Failures by step', r.failureByStep, true)}
          ${renderCounts('Failures by reason', r.failureByReason, true)}
          ${renderCounts('CI results', r.ci.resultBreakdown)}
          ${renderCounts('Review loops', r.reviewLoops.distribution)}
          ${renderCounts('Runs by model', r.byModel)} ${renderTokens(r)}
          ${renderCounts('Runs by runner', r.byRunner)}
          ${renderCounts('Runs by template', r.byTemplate)} ${renderNudges(r)}
        </div>`}
  </section>`;
}
