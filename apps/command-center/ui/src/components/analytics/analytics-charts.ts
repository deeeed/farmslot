import { html, nothing, svg, type TemplateResult } from 'lit';

import {
  type AnalyticsCostResult,
  type AnalyticsMetric,
  analyticsTimeline,
  formatUsageMetric,
  formatUsagePct,
  USAGE_BILLING_LABELS,
  type UsageBillingMode,
} from '@farmslot/protocol';
import { BILLING_COLORS } from '@farmslot/theme';

import { colors } from '../../styles/theme-tokens.js';

// Hand-rolled inline SVG charts for the cost view. No chart library: native <title> hover.

const W = 720;
const H = 200;
const PAD_LEFT = 48;
const PAD_BOTTOM = 22;
const PAD_TOP = 8;

/** Stacked bars per bucket, one segment per billing mode. */
export function renderStackedBars(
  cost: AnalyticsCostResult,
  metric: AnalyticsMetric,
): TemplateResult {
  const { bars, max } = analyticsTimeline(cost, metric);
  if (!bars.length)
    return html`<div class="chart-empty" data-chart="timeline">No usage in this range.</div>`;
  const plotW = W - PAD_LEFT;
  const plotH = H - PAD_BOTTOM - PAD_TOP;
  const slot = plotW / bars.length;
  const barW = Math.max(1, slot * 0.82);
  const labelEvery = Math.max(1, Math.ceil(bars.length / 8));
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
        <text x=${PAD_LEFT - 4} y=${y + 3} text-anchor="end" class="axis">${formatUsageMetric(max * f, metric)}</text>`;
    })}
    ${bars.map(({ t, label, total, segments }, i) => {
      const x = PAD_LEFT + i * slot + (slot - barW) / 2;
      let y = PAD_TOP + plotH;
      const rects = segments.map(({ mode, value }) => {
        const h = (value / max) * plotH;
        y -= h;
        return svg`<rect x=${x} y=${y} width=${barW} height=${h} fill=${BILLING_COLORS[mode]}
          data-billing=${mode}><title>${label} · ${USAGE_BILLING_LABELS[mode]}: ${formatUsageMetric(value, metric)}</title></rect>`;
      });
      const tick =
        i % labelEvery === 0
          ? svg`<text x=${x + barW / 2} y=${H - 6} text-anchor="middle" class="axis">${label}</text>`
          : nothing;
      return svg`<g data-bucket=${t}><title>${label}: ${formatUsageMetric(total, metric)}</title>${rects}${tick}</g>`;
    })}
  </svg>`;
}

/** One horizontal share bar split by billing mode. */
export function renderShareBar(parts: ReadonlyArray<{ mode: UsageBillingMode; share: number }>) {
  const shown = parts.filter((p) => p.share > 0);
  if (!shown.length) return html`<div class="share-bar empty"></div>`;
  return html`<div class="share-bar" role="img" aria-label="Billing split">
    ${shown.map(
      (p) =>
        html`<span
          style="width:${p.share * 100}%;background:${BILLING_COLORS[p.mode]}"
          title="${USAGE_BILLING_LABELS[p.mode]} ${formatUsagePct(p.share)}"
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
