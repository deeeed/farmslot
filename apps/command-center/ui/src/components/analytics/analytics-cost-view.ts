import { html, nothing } from 'lit';

import {
  addUsageTotals,
  type AnalyticsCostResult,
  type AnalyticsMetric,
  type AnalyticsTopRun,
  type AnalyticsUsageTotals,
  emptyUsageTotals,
  type UsageBillingMode,
  usageCacheHitRate,
} from '@farmslot/protocol';

import {
  BILLING_COLORS,
  BILLING_LABELS,
  BILLING_ORDER,
  renderShareBar,
  renderSparkline,
  renderStackedBars,
  renderValueBar,
} from './analytics-charts.js';
import {
  deltaLabel,
  formatBilled,
  formatPct,
  formatTokens,
  formatUsd,
  formatValue,
  pointsDelta,
  pricedDelta,
} from './analytics-format.js';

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

const METRICS: ReadonlyArray<{ id: AnalyticsMetric; label: string }> = [
  { id: 'value', label: 'API-equiv $' },
  { id: 'billed', label: 'Billed $' },
  { id: 'tokens', label: 'Tokens' },
];

function kpi(label: string, value: string, delta: string | null, note: string, testId: string) {
  return html`<div class="kpi" data-kpi=${testId}>
    <span class="kpi-label">${label}</span>
    <strong>${value}</strong>
    ${delta ? html`<span class="kpi-delta">${delta}</span>` : nothing}
    <span class="kpi-note">${note}</span>
  </div>`;
}

function renderKpis(cost: AnalyticsCostResult) {
  const t = cost.totals;
  const p = cost.previous;
  const hit = usageCacheHitRate(t);
  const previousHit = p ? usageCacheHitRate(p) : null;
  const failShare = t.valueUsd > 0 ? cost.failedValueUsd / t.valueUsd : null;
  const failedNote =
    cost.failedValueUsd === 0 && cost.failedUnpricedReceipts
      ? 'failed + cancelled runs, unpriced'
      : failShare != null
        ? `${formatPct(failShare)} of value${cost.failedUnpricedReceipts ? ' (priced only)' : ''}`
        : 'failed + cancelled runs';
  return html`<div class="kpis">
    ${kpi(
      'Billed spend',
      formatBilled(t.billedUsd, cost.meteredUnpricedReceipts),
      pricedDelta(t.billedUsd, p?.billedUsd, {
        unpricedNow: cost.meteredUnpricedReceipts,
        unpricedBefore: cost.previousMeteredUnpricedReceipts,
      }),
      'Metered API only: what lands on an invoice',
      'billed',
    )}
    ${kpi(
      'API-equivalent value',
      formatValue(t),
      pricedDelta(t.valueUsd, p?.valueUsd, {
        unpricedNow: t.unpricedReceipts,
        unpricedBefore: p?.unpricedReceipts,
      }),
      'Shadow value at reference rates, incl. subscription and local',
      'value',
    )}
    ${kpi(
      'Tokens',
      formatTokens(t.totalTokens),
      deltaLabel(t.totalTokens, p?.totalTokens),
      `${formatTokens(t.outputTokens)} output · ${formatTokens(t.cacheReadTokens)} cache read`,
      'tokens',
    )}
    ${kpi(
      'Cache hit rate',
      formatPct(hit),
      pointsDelta(hit, previousHit),
      `saved ${formatUsd(t.cacheSavingsUsd)} vs uncached input`,
      'cache',
    )}
    ${kpi(
      'Runs',
      String(cost.runs),
      deltaLabel(cost.runs, cost.previousRuns),
      `${cost.sessions} chat/Co-Pilot sessions${
        cost.p50RunValueUsd != null ? ` · p50 ${formatUsd(cost.p50RunValueUsd)}/run` : ''
      }`,
      'runs',
    )}
    ${kpi(
      'Spent on failed runs',
      formatValue({
        valueUsd: cost.failedValueUsd,
        unpricedReceipts: cost.failedUnpricedReceipts,
      }),
      pricedDelta(cost.failedValueUsd, cost.previousFailedValueUsd, {
        unpricedNow: cost.failedUnpricedReceipts,
        unpricedBefore: cost.previousFailedUnpricedReceipts,
      }),
      failedNote,
      'failed',
    )}
  </div>`;
}

function billingTotals(cost: AnalyticsCostResult) {
  const by = new Map<UsageBillingMode, AnalyticsUsageTotals>();
  for (const m of cost.byModel)
    by.set(m.billing, addUsageTotals(by.get(m.billing) ?? emptyUsageTotals(), m));
  return BILLING_ORDER.flatMap((mode) => {
    const totals = by.get(mode);
    return totals ? [{ mode, totals }] : [];
  });
}

/** Billed amount, with the shadow value labelled for modes billed $0. Unpriced is never $0. */
function billedText(mode: UsageBillingMode, t: AnalyticsUsageTotals): string {
  if (mode === 'metered') return `billed ${formatBilled(t.billedUsd, t.unpricedReceipts)}`;
  if (mode === 'unknown') return `value ${formatValue(t)}`;
  return `billed $0 · shadow ${formatValue(t)}`;
}

function renderBillingCard(cost: AnalyticsCostResult) {
  const rows = billingTotals(cost);
  // One unit for the whole bar: value when anything is priced, else tokens.
  const byValue = rows.some((r) => r.totals.valueUsd > 0);
  const hits = cost.series.map((b) => {
    const read = BILLING_ORDER.reduce((s, m) => s + b.byBilling[m].cacheReadTokens, 0);
    const total = BILLING_ORDER.reduce((s, m) => s + b.byBilling[m].totalTokens, 0);
    return total > 0 ? read / total : null;
  });
  const t = cost.totals;
  return html`<div class="card" data-card="billing">
    <h3>Billing split</h3>
    ${renderShareBar(
      rows.map((r) => ({
        mode: r.mode,
        value: byValue ? r.totals.valueUsd : r.totals.totalTokens,
      })),
    )}
    <ul class="legend-list">
      ${rows.map(
        (r) =>
          html`<li data-billing=${r.mode}>
            <i style="background:${BILLING_COLORS[r.mode]}"></i>${BILLING_LABELS[r.mode]}
            <strong>${billedText(r.mode, r.totals)}</strong>
            <small>${formatTokens(r.totals.totalTokens)} tok</small>
          </li>`,
      )}
    </ul>
    <h3>Cache efficiency</h3>
    ${renderSparkline(hits, 'Cache read share over time')}
    <p class="muted small">
      Hit rate ${formatPct(usageCacheHitRate(t))} · ${formatTokens(t.cacheReadTokens)} read ·
      ${formatTokens(t.cacheWriteTokens)} written · saved ${formatUsd(t.cacheSavingsUsd)}
    </p>
  </div>`;
}

function renderTimeline(context: CostViewContext) {
  const { cost, metric } = context;
  return html`<div class="card timeline" data-card="timeline">
    <div class="card-head">
      <h3>Timeline</h3>
      <div class="segmented" role="group" aria-label="Chart metric">
        ${METRICS.map(
          (m) =>
            html`<button
              class=${metric === m.id ? 'active' : ''}
              data-metric=${m.id}
              aria-pressed=${metric === m.id}
              @click=${() => context.onMetric(m.id)}
            >
              ${m.label}
            </button>`,
        )}
      </div>
    </div>
    ${renderStackedBars(cost.series, metric, cost.bucket === 'hour')}
    <div class="legend-row">
      ${BILLING_ORDER.map(
        (m) =>
          html`<span><i style="background:${BILLING_COLORS[m]}"></i>${BILLING_LABELS[m]}</span>`,
      )}
    </div>
  </div>`;
}

const cachePct = (t: AnalyticsUsageTotals) => formatPct(usageCacheHitRate(t));

function renderProjects(context: CostViewContext) {
  const rows = context.cost.byProject;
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
                <td>${renderValueBar(r.valueUsd, max, formatValue(r))}</td>
                <td class="num">${formatUsd(r.billedUsd)}</td>
                <td class="num">${formatTokens(r.totalTokens)}</td>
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
                  ${renderValueBar(r.valueUsd, max, formatValue(r))}
                  ${r.unpricedReceipts
                    ? html`<small class="warn">${r.unpricedReceipts} unpriced</small>`
                    : nothing}
                </td>
                <td class="num">
                  ${r.billing === 'metered'
                    ? formatBilled(r.billedUsd, r.unpricedReceipts)
                    : formatUsd(r.billedUsd)}
                </td>
                <td class="num">${formatTokens(r.totalTokens)}</td>
                <td class="num">${cachePct(r)}</td>
              </tr>`,
          )}
        </tbody>
      </table>
    </div>
  </div>`;
}

function renderTotalsList(title: string, entries: Record<string, AnalyticsUsageTotals>) {
  const rows = Object.entries(entries).sort((a, b) => b[1].valueUsd - a[1].valueUsd);
  return html`<h3>${title}</h3>
    <ul class="totals-list">
      ${rows.map(
        ([k, t]) =>
          html`<li>
            <span>${k}</span><strong>${formatValue(t)}</strong
            ><small>${formatTokens(t.totalTokens)}</small>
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
                <span>${s.seat}</span><strong>${billedText(s.billing, s)}</strong
                ><small>${formatTokens(s.totalTokens)}</small>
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
                <strong>${formatValue(r)}</strong>
                <span class="muted">${formatTokens(r.totalTokens)}</span>
              </summary>
              <ul class="slices">
                ${r.slices.map(
                  (s) =>
                    html`<li>
                      <span>${s.role}</span><span>${s.model}</span
                      ><span class="tag" style="border-color:${BILLING_COLORS[s.billing]}"
                        >${s.billing}</span
                      ><strong>${formatValue(s)}</strong
                      ><span class="muted">${formatTokens(s.totalTokens)}</span>
                    </li>`,
                )}
              </ul>
            </details>`,
        )}
  </div>`;
}

function coverageLine(cost: AnalyticsCostResult) {
  const t = cost.totals;
  const c = cost.coverage;
  const notes = [
    t.unpricedReceipts
      ? `${t.unpricedReceipts} unpriced receipt(s) excluded from $ ("+" marks a value with unpriced usage)`
      : '',
    c.tokensOnly ? `${c.tokensOnly} tokens-only record(s)` : '',
    c.legacyNoUsage ? `${c.legacyNoUsage} legacy record(s) without usage` : '',
  ].filter(Boolean);
  return notes.length
    ? html` · <span class="warn" data-coverage>${notes.join(' · ')}</span>`
    : nothing;
}

export function renderCostView(context: CostViewContext) {
  const { cost, projects } = context;
  const scope =
    projects.length === 0
      ? 'all projects'
      : projects.length === 1
        ? projects[0]
        : `${projects.length} projects`;
  return html`<section data-analytics-view="cost" class=${context.loading ? 'reloading' : ''}>
    ${projects.length === 1
      ? html`<button class="link back" data-action="all-projects" @click=${context.onBack}>
          ← All projects
        </button>`
      : nothing}
    <p class="summary">
      Showing <strong>${scope}</strong> · ${cost.runs} terminal runs · ${cost.sessions} sessions
      ${coverageLine(cost)}
    </p>
    ${renderKpis(cost)}
    <div class="cost-grid">
      ${renderTimeline(context)} ${renderBillingCard(cost)} ${renderProjects(context)}
      ${renderModels(cost)} ${renderSeats(cost)} ${renderTopRuns(cost)}
    </div>
  </section>`;
}
