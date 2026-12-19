import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type ProviderRunnerAccountStatus,
  quotaTone,
  quotaWindowTitle,
  runnerQuotaRows,
  type SeatQuotaWindowModel,
} from '@farmslot/protocol';

import { colors, fonts, radii } from '../../styles/theme-tokens.js';

import { configText } from './config-contrast.js';

const TICK_MS = 30_000;

const FILL = {
  ok: colors.statusOk,
  warn: colors.statusWarn,
  fail: colors.statusFail,
  unknown: colors.textMuted,
} as const;

function fill(remaining: number | null): string {
  return FILL[quotaTone(remaining)];
}

function renderWindow(window: SeatQuotaWindowModel) {
  const width = window.remaining ?? 0;
  return html`<span class="sq-window" data-window=${window.kind}>
    <span class="sq-label">${quotaWindowTitle(window)}</span>
    <span class="sq-bar" role="meter" aria-valuenow=${width} aria-valuemin="0" aria-valuemax="100"
      ><span class="sq-fill" style="width:${width}%;background:${fill(window.remaining)}"></span
    ></span>
    <span class="sq-pct">${window.remaining === null ? 'n/a' : `${window.remaining}%`}</span>
    ${window.resetIn
      ? html`<span class="sq-reset" data-testid="seat-quota-reset">resets ${window.resetIn}</span>`
      : nothing}
  </span>`;
}

/** Quota rows for one runner: window bars, live reset countdown, active/cooling. */
@customElement('seat-quota-rows')
export class SeatQuotaRows extends LitElement {
  @property({ attribute: false }) runner?: ProviderRunnerAccountStatus;
  @state() private _now = Date.now();
  private _timer?: ReturnType<typeof setInterval>;

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this._timer = setInterval(() => (this._now = Date.now()), TICK_MS);
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    clearInterval(this._timer);
    this._timer = undefined;
  }

  override render() {
    const rows = this.runner ? runnerQuotaRows(this.runner, this._now) : [];
    // Seats always show; a seatless runner shows its host row only once it reports quota.
    if (!this.runner?.seats?.length && !rows.some((row) => row.windows.length)) return nothing;
    return html`
      <style>
        seat-quota-rows {
          display: block;
          margin-top: 4px;
        }
        seat-quota-rows .sq-row {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: 4px 10px;
          padding: 3px 0;
          font-family: ${fonts.mono};
          font-size: ${fonts.sizeXs};
        }
        seat-quota-rows .sq-name {
          color: ${colors.textPrimary};
          font-weight: 600;
          min-width: 90px;
        }
        seat-quota-rows .sq-email,
        seat-quota-rows .sq-empty,
        seat-quota-rows .sq-reset {
          color: ${configText.muted};
        }
        seat-quota-rows .sq-state {
          border: 1px solid ${colors.bgCardHover};
          border-radius: ${radii.sm};
          padding: 0 5px;
          color: ${colors.textSecondary};
        }
        seat-quota-rows .sq-row[data-state='active'] .sq-state {
          border-color: ${colors.statusOk};
          color: ${colors.statusOk};
        }
        seat-quota-rows .sq-row[data-state='cooling'] .sq-state {
          border-color: ${colors.statusWarn};
          color: ${colors.statusWarn};
        }
        seat-quota-rows .sq-window {
          display: inline-flex;
          align-items: center;
          gap: 4px;
        }
        seat-quota-rows .sq-bar {
          display: inline-block;
          width: 64px;
          height: 6px;
          border-radius: 3px;
          background: ${colors.bgInput};
          overflow: hidden;
        }
        seat-quota-rows .sq-fill {
          display: block;
          height: 100%;
        }
      </style>
      ${rows.map(
        (row) =>
          html`<div
            class="sq-row"
            data-testid="seat-quota-row"
            data-seat=${row.profile}
            data-state=${row.state}
          >
            <span class="sq-name">${row.profile}</span>
            <span class="sq-state" data-testid="seat-quota-state"
              >${row.state === 'cooling'
                ? `cooling ${row.coolingFor ?? ''}`.trim()
                : row.state}</span
            >
            ${row.windows.length
              ? row.windows.map(renderWindow)
              : html`<span class="sq-empty">${row.error ?? 'quota not reported'}</span>`}
            ${row.sampleAge
              ? html`<span class="sq-empty" data-testid="seat-quota-age"
                  >read ${row.sampleAge} ago</span
                >`
              : nothing}
            ${row.email ? html`<span class="sq-email">${row.email}</span>` : nothing}
          </div>`,
      )}
    `;
  }
}

/** One row per seat, plus the host login's windows (e.g. Antigravity's model pools). */
export function renderRunnerQuota(runner: ProviderRunnerAccountStatus) {
  return html`<seat-quota-rows .runner=${runner}></seat-quota-rows>`;
}

declare global {
  interface HTMLElementTagNameMap {
    'seat-quota-rows': SeatQuotaRows;
  }
}
