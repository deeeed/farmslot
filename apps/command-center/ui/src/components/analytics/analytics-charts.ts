import { html, nothing, svg, type TemplateResult } from 'lit';

import type {
  AnalyticsCostSeriesBucket,
  AnalyticsMetric,
  UsageBillingMode,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';

import { formatMetric } from './analytics-format.js';

// Hand-rolled inline SVG charts for the cost view. No chart library: native <title> hover.

export const BILLING_ORDER: readonly UsageBillingMode[] = [
  'subscription',
  'metered',
  'local',
  'unknown',
];

export const BILLING_LABELS: Readonly<Record<UsageBillingMode, string>> = {
  subscription: 'Flat subscription',
  metered: 'Metered API',
  local: 'Local inference',
  unknown: 'Unknown billing',
};

export const BILLING_COLORS: Readonly<Record<UsageBillingMode, string>> = {
  subscription: '#6b9cf0',
  metered: '#e3a33b',
  local: '#3ec48f',
  unknown: colors.statusUnknown,
};

const W = 720;
const H = 200;
const PAD_LEFT = 48;
const PAD_BOTTOM = 22;
const PAD_TOP = 8;

function metricValue(
  bucket: AnalyticsCostSeriesBucket,
  mode: UsageBillingMode,
  metric: AnalyticsMetric,
): number {
  const point = bucket.byBilling[mode];
  if (metric === 'billed') return point.billedUsd;
  if (metric === 'tokens') return point.totalTokens;
  return point.valueUsd;
}

function bucketLabel(t: string, hourly: boolean): string {
  const d = new Date(t);
  return hourly
    ? `${String(d.getUTCHours()).padStart(2, '0')}:00`
    : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/** Stacked bars per bucket, one segment per billing mode. */
export function renderStackedBars(
  series: readonly AnalyticsCostSeriesBucket[],
  metric: AnalyticsMetric,
  hourly: boolean,
): TemplateResult {
  if (!series.length)
    return html`<div class="chart-empty" data-chart="timeline">No usage in this range.</div>`;
  const totals = series.map((b) =>
    BILLING_ORDER.reduce((s, m) => s + metricValue(b, m, metric), 0),
  );
  const max = Math.max(...totals, 0) || 1;
  const plotW = W - PAD_LEFT;
  const plotH = H - PAD_BOTTOM - PAD_TOP;
  const slot = plotW / series.length;
  const barW = Math.max(1, slot * 0.82);
  const labelEvery = Math.max(1, Math.ceil(series.length / 8));
  const ticks = [0, 0.5, 1];
  return html`<svg
    class="chart"
    data-chart="timeline"
    viewBox="0 0 ${W} ${H}"
    role="img"
    aria-label="Usage over time by billing mode"
  >
    ${ticks.map((f) => {
      const y = PAD_TOP + plotH * (1 - f);
      return svg`<line x1=${PAD_LEFT} x2=${W} y1=${y} y2=${y} stroke=${colors.bgCard} stroke-width="1"></line>
        <text x=${PAD_LEFT - 4} y=${y + 3} text-anchor="end" class="axis">${formatMetric(max * f, metric)}</text>`;
    })}
    ${series.map((bucket, i) => {
      const x = PAD_LEFT + i * slot + (slot - barW) / 2;
      let y = PAD_TOP + plotH;
      const label = bucketLabel(bucket.t, hourly);
      const segments = BILLING_ORDER.map((mode) => {
        const v = metricValue(bucket, mode, metric);
        if (v <= 0) return nothing;
        const h = (v / max) * plotH;
        y -= h;
        return svg`<rect x=${x} y=${y} width=${barW} height=${h} fill=${BILLING_COLORS[mode]}
          data-billing=${mode}><title>${label} · ${BILLING_LABELS[mode]}: ${formatMetric(v, metric)}</title></rect>`;
      });
      const tick =
        i % labelEvery === 0
          ? svg`<text x=${x + barW / 2} y=${H - 6} text-anchor="middle" class="axis">${label}</text>`
          : nothing;
      return svg`<g data-bucket=${bucket.t}><title>${label}: ${formatMetric(totals[i] ?? 0, metric)}</title>${segments}${tick}</g>`;
    })}
  </svg>`;
}

/** One horizontal share bar split by billing mode. */
export function renderShareBar(parts: ReadonlyArray<{ mode: UsageBillingMode; value: number }>) {
  const total = parts.reduce((s, p) => s + p.value, 0);
  if (total <= 0) return html`<div class="share-bar empty"></div>`;
  return html`<div class="share-bar" role="img" aria-label="Billing split">
    ${parts
      .filter((p) => p.value > 0)
      .map(
        (p) =>
          html`<span
            style="width:${(p.value / total) * 100}%;background:${BILLING_COLORS[p.mode]}"
            title="${BILLING_LABELS[p.mode]} ${Math.round((p.value / total) * 100)}%"
          ></span>`,
      )}
  </div>`;
}

/** Thin line of a 0-1 ratio over buckets (cache hit rate). */
export function renderSparkline(values: ReadonlyArray<number | null>, label: string) {
  const points = values
    .map((v, i) =>
      v == null ? null : { x: (i / Math.max(1, values.length - 1)) * 300, y: 36 - v * 32 },
    )
    .filter((p): p is { x: number; y: number } => p !== null);
  if (points.length < 2) return nothing;
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  return html`<svg
    class="sparkline"
    viewBox="0 0 300 40"
    preserveAspectRatio="none"
    role="img"
    aria-label=${label}
  >
    <path d=${d} fill="none" stroke=${BILLING_COLORS.subscription} stroke-width="1.5"></path>
  </svg>`;
}

/** Inline value bar for table rows. */
export function renderValueBar(value: number, max: number, text: string) {
  const width = max > 0 ? Math.max(1, (value / max) * 100) : 0;
  return html`<div class="value-bar"><span style="width:${width}%"></span><em>${text}</em></div>`;
}
