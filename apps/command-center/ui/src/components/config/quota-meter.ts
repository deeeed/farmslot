import { css, html, nothing } from 'lit';

import {
  PACE_GAP_POINTS,
  type QuotaPace,
  quotaPace,
  quotaWindowTitle,
  type SeatQuotaWindowModel,
  utilizationTone,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';

export const QUOTA_FILL = {
  ok: '#22c55e',
  warn: '#f59e0b',
  fail: '#ef4444',
  unknown: colors.textMuted,
} as const;

export const quotaMeterStyles = css`
  .qm {
    display: grid;
    grid-template-columns: minmax(28px, auto) minmax(60px, 1fr) 72px;
    align-items: center;
    gap: 2px 8px;
    min-width: 0;
  }
  .qm-track {
    position: relative;
    height: 8px;
  }
  .qm-bar {
    height: 100%;
    border-radius: 4px;
    overflow: hidden;
    background: var(--qm-track, #2a2f3a);
  }
  .qm-fill {
    display: block;
    height: 100%;
  }
  .qm-pace {
    position: absolute;
    top: -3px;
    bottom: -3px;
    width: 2px;
    margin-left: -1px;
    border-radius: 1px;
    background: var(--qm-ink, #fff);
  }
  .qm-pct {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .qm-note {
    grid-column: 1 / -1;
    display: flex;
    flex-wrap: wrap;
    gap: 2px 10px;
    color: var(--qm-muted, #9aa4b2);
  }
  .qm-note .ahead {
    color: #fbbf24;
    font-weight: 600;
  }
`;

/** Shown only for a gap an operator would act on. */
function paceText({ gap, state }: QuotaPace): string | null {
  if (state === 'even') return null;
  return state === 'ahead' ? `${gap} pts ahead of pace` : `${-gap} pts under pace`;
}

/** One quota window: use, a tick where even spending would be, and when it resets. */
export function renderQuotaMeter(window: SeatQuotaWindowModel, nowMs: number) {
  const title = quotaWindowTitle(window);
  const used = window.used ?? 0;
  const pace = quotaPace(window, nowMs);
  const gap = pace && paceText(pace);
  return html`<div class="qm" data-window=${window.kind} data-window-label=${window.label}>
    <span>${window.label}</span>
    <span
      class="qm-track"
      role="meter"
      aria-label="${title} utilization"
      aria-valuenow=${used}
      aria-valuemin="0"
      aria-valuemax="100"
      aria-valuetext=${window.used === null
        ? 'not reported'
        : `${used}% used${pace ? `, even pace ${pace.expected}%` : ''}`}
    >
      <div class="qm-bar">
        <span
          class="qm-fill"
          style="width:${used}%;background:${QUOTA_FILL[utilizationTone(window.used)]}"
        ></span>
      </div>
      ${pace
        ? html`<span
            class="qm-pace"
            data-testid="quota-pace-marker"
            data-pace=${pace.state}
            style="left:${pace.expected}%"
            title="Even spending would be at ${pace.expected}% now. Gaps over ${PACE_GAP_POINTS} points are flagged."
          ></span>`
        : nothing}
    </span>
    <span class="qm-pct">${window.used === null ? 'n/a' : `${window.used}% used`}</span>
    ${window.resetIn || gap
      ? html`<span class="qm-note">
          ${window.resetIn
            ? html`<span data-testid="quota-reset">resets ${window.resetIn}</span>`
            : nothing}
          ${gap
            ? html`<span class=${pace.state} data-testid="quota-pace-gap">${gap}</span>`
            : nothing}
        </span>`
      : nothing}
  </div>`;
}
