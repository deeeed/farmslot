import { html, nothing } from 'lit';

import {
  ANALYTICS_METRIC_LABELS,
  ANALYTICS_METRICS,
  analyticsBillingSplit,
  analyticsCostKpis,
  type AnalyticsCostResult,
  analyticsCoverageNotes,
  type AnalyticsMetric,
  analyticsScopeLabel,
  type AnalyticsTopRun,
  analyticsTotalsRows,
  type AnalyticsUsageTotals,
  formatPricedUsd,
  formatUsagePct,
  formatUsageTokens,
  formatUsageUsd,
  formatUsageValue,
  projectBilledText,
  USAGE_BILLING_LABELS,
  USAGE_BILLING_MODES,
  usageBilledText,
  usageCacheHitRate,
} from '@farmslot/protocol';
import { BILLING_COLORS } from '@farmslot/theme';

import {
  renderShareBar,
  renderSparkline,
  renderStackedBars,
  renderValueBar,
} from './analytics-charts.js';

// Cost tab: billed spend kept apart from API-equivalent value; unpriced receipts are counted
// and labelled, never shown as $0.

export interface CostViewContext {
  cost: AnalyticsCostResult;
  projects: readonly string[];
  metric: AnalyticsMetric;
  loading: boolean;
  onMetric: (metric: AnalyticsMetric) => void;
  onDrill: (project: string) => void;
  onBack: () => void;
}

function renderKpis(cost: AnalyticsCostResult) {
  return html`<div class="kpis">
    ${analyticsCostKpis(cost).map(
      ({ id, label, value, delta, note }) =>
        html`<div class="kpi" data-kpi=${id}>
          <span class="kpi-label">${label}</span>
          <strong>${value}</strong>
          ${delta ? html`<span class="kpi-delta">${delta}</span>` : nothing}
          <span class="kpi-note">${note}</span>
        </div>`,
    )}
  </div>`;
}

function renderBillingCard(cost: AnalyticsCostResult) {
  const rows = analyticsBillingSplit(cost);
  const hits = cost.series.map((b) => {
    const read = USAGE_BILLING_MODES.reduce((s, m) => s + b.byBilling[m].cacheReadTokens, 0);
    const total = USAGE_BILLING_MODES.reduce((s, m) => s + b.byBilling[m].totalTokens, 0);
    return total > 0 ? read / total : null;
  });
  const t = cost.totals;
  return html`<div class="card" data-card="billing">
    <h3>Billing split</h3>
    ${renderShareBar(rows)}
    <ul class="legend-list">
      ${rows.map(
        (r) =>
          html`<li data-billing=${r.mode}>
            <i style="background:${BILLING_COLORS[r.mode]}"></i>${USAGE_BILLING_LABELS[r.mode]}
            <strong>${usageBilledText(r.mode, r.totals)}</strong>
            <small>${formatUsageTokens(r.totals.totalTokens)} tok</small>
          </li>`,
      )}
    </ul>
    <h3>Cache efficiency</h3>
    ${renderSparkline(hits, 'Cache read share over time')}
    <p class="muted small">
      Hit rate ${formatUsagePct(usageCacheHitRate(t))} · ${formatUsageTokens(t.cacheReadTokens)}
      read · ${formatUsageTokens(t.cacheWriteTokens)} written · saved
      ${formatUsageUsd(t.cacheSavingsUsd)}
    </p>
  </div>`;
}

function renderTimeline(context: CostViewContext) {
  const { cost, metric } = context;
  return html`<div class="card timeline" data-card="timeline">
    <div class="card-head">
      <h3>Timeline</h3>
      <div class="segmented" role="group" aria-label="Chart metric">
        ${ANALYTICS_METRICS.map(
          (id) =>
            html`<button
              class=${metric === id ? 'active' : ''}
              data-metric=${id}
              aria-pressed=${metric === id}
              @click=${() => context.onMetric(id)}
            >
              ${ANALYTICS_METRIC_LABELS[id]}
            </button>`,
        )}
      </div>
    </div>
    ${renderStackedBars(cost, metric)}
    <div class="legend-row">
      ${USAGE_BILLING_MODES.map(
        (m) =>
          html`<span
            ><i style="background:${BILLING_COLORS[m]}"></i>${USAGE_BILLING_LABELS[m]}</span
          >`,
      )}
    </div>
  </div>`;
}

const cachePct = (t: AnalyticsUsageTotals) => formatUsagePct(usageCacheHitRate(t));

function renderProjects(context: CostViewContext) {
  const { cost } = context;
  const rows = cost.byProject;
  if (context.projects.length === 1) return nothing;
  const max = Math.max(0, ...rows.map((r) => r.valueUsd));
  return html`<div class="card wide" data-card="projects">
    <h3>Projects <small class="muted">click a name to drill in</small></h3>
    <div class="table-scroll">
      <table>
        <thead>
          <tr>
            <th>Project</th>
            <th>API-equiv value</th>
            <th class="num">Billed</th>
            <th class="num">Tokens</th>
            <th class="num">Cache</th>
            <th class="num">Runs</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map(
            (r) =>
              html`<tr data-project=${r.project}>
                <td>
                  <button
                    class="link"
                    data-drill=${r.project}
                    @click=${() => context.onDrill(r.project)}
                  >
                    ${r.project}
                  </button>
                </td>
                <td>${renderValueBar(r.valueUsd, max, formatUsageValue(r))}</td>
                <td class="num">${projectBilledText(cost, r)}</td>
                <td class="num">${formatUsageTokens(r.totalTokens)}</td>
                <td class="num">${cachePct(r)}</td>
                <td class="num">
                  ${r.runs}${r.sessions ? html` <small>+${r.sessions}s</small>` : nothing}
                </td>
              </tr>`,
          )}
        </tbody>
      </table>
    </div>
  </div>`;
}

function renderModels(cost: AnalyticsCostResult) {
  const max = Math.max(0, ...cost.byModel.map((r) => r.valueUsd));
  return html`<div class="card wide" data-card="models">
    <h3>Provider / model</h3>
    <div class="table-scroll">
      <table>
        <thead>
          <tr>
            <th>Model</th>
            <th>Billing</th>
            <th>API-equiv value</th>
            <th class="num">Billed</th>
            <th class="num">Tokens</th>
            <th class="num">Cache</th>
          </tr>
        </thead>
        <tbody>
          ${cost.byModel.map(
            (r) =>
              html`<tr>
                <td>${r.model}</td>
                <td>
                  <span class="tag" style="border-color:${BILLING_COLORS[r.billing]}"
                    >${r.billing}</span
                  >
                </td>
                <td>
                  ${renderValueBar(r.valueUsd, max, formatUsageValue(r))}
                  ${r.unpricedReceipts
                    ? html`<small class="warn">${r.unpricedReceipts} unpriced</small>`
                    : nothing}
                </td>
                <td class="num">
                  ${r.billing === 'metered'
                    ? formatPricedUsd(r.billedUsd, r.unpricedReceipts)
                    : formatUsageUsd(r.billedUsd)}
                </td>
                <td class="num">${formatUsageTokens(r.totalTokens)}</td>
                <td class="num">${cachePct(r)}</td>
              </tr>`,
          )}
        </tbody>
      </table>
    </div>
  </div>`;
}

function renderTotalsList(title: string, entries: Record<string, AnalyticsUsageTotals>) {
  return html`<h3>${title}</h3>
    <ul class="totals-list">
      ${analyticsTotalsRows(entries).map(
        ({ key, totals }) =>
          html`<li>
            <span>${key}</span><strong>${formatUsageValue(totals)}</strong
            ><small>${formatUsageTokens(totals.totalTokens)}</small>
          </li>`,
      )}
    </ul>`;
}

function renderSeats(cost: AnalyticsCostResult) {
  return html`<div class="card" data-card="seats">
    <h3>Seats &amp; accounts</h3>
    ${cost.bySeat.length
      ? html`<ul class="totals-list">
          ${cost.bySeat.map(
            (s) =>
              html`<li data-seat=${s.seat}>
                <span>${s.seat}</span><strong>${usageBilledText(s.billing, s)}</strong
                ><small>${formatUsageTokens(s.totalTokens)}</small>
              </li>`,
          )}
        </ul>`
      : html`<p class="muted small">No seat labels recorded in this range.</p>`}
    ${renderTotalsList('By role', cost.byRole)} ${renderTotalsList('By flow', cost.byFlow)}
  </div>`;
}

function topRunLink(run: AnalyticsTopRun) {
  const label = run.title ?? run.runId;
  return run.kind === 'run'
    ? html`<a href=${`#run/${run.runId}?tab=cost`} data-run=${run.runId}>${label}</a>`
    : html`<span data-session=${run.runId}>${label}</span>`;
}

function renderTopRuns(cost: AnalyticsCostResult) {
  return html`<div class="card wide" data-card="top-runs">
    <h3>Most expensive runs &amp; sessions</h3>
    ${cost.topRuns.length === 0
      ? html`<p class="muted small">No usage recorded in this range.</p>`
      : cost.topRuns.map(
          (r) =>
            html`<details class="top-run" data-top-run=${r.runId}>
              <summary>
                <span class="top-title">${topRunLink(r)}</span>
                <span class="muted">${r.project} · ${r.status}</span>
                <strong>${formatUsageValue(r)}</strong>
                <span class="muted">${formatUsageTokens(r.totalTokens)}</span>
              </summary>
              <ul class="slices">
                ${r.slices.map(
                  (s) =>
                    html`<li>
                      <span>${s.role}</span><span>${s.model}</span
                      ><span class="tag" style="border-color:${BILLING_COLORS[s.billing]}"
                        >${s.billing}</span
                      ><strong>${formatUsageValue(s)}</strong
                      ><span class="muted">${formatUsageTokens(s.totalTokens)}</span>
                    </li>`,
                )}
              </ul>
            </details>`,
        )}
  </div>`;
}

export function renderCostView(context: CostViewContext) {
  const { cost, projects } = context;
  const notes = analyticsCoverageNotes(cost);
  return html`<section data-analytics-view="cost" class=${context.loading ? 'reloading' : ''}>
    ${projects.length === 1
      ? html`<button class="link back" data-action="all-projects" @click=${context.onBack}>
          ← All projects
        </button>`
      : nothing}
    <p class="summary">
      Showing <strong>${analyticsScopeLabel(projects)}</strong> · ${cost.runs} terminal runs ·
      ${cost.sessions} sessions
      ${notes.length
        ? html` · <span class="warn" data-coverage>${notes.join(' · ')}</span>`
        : nothing}
    </p>
    ${renderKpis(cost)}
    <div class="cost-grid">
      ${renderTimeline(context)} ${renderBillingCard(cost)} ${renderProjects(context)}
      ${renderModels(cost)} ${renderSeats(cost)} ${renderTopRuns(cost)}
    </div>
  </section>`;
}
