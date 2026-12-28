import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  accountDisplayName,
  formatAuthExpiryWarning,
  maskEmailText,
  type ProviderRunnerAccountStatus,
  runnerQuotaRows,
  tightestQuotaWindow,
} from '@farmslot/protocol';

import { colors, fonts, radii } from '../../styles/theme-tokens.js';

import { configText } from './config-contrast.js';
import { quotaMeterStyles, renderQuotaMeter } from './quota-meter.js';

const TICK_MS = 30_000;

/** One row per seat of one runner: state, login warning, and the window closest to its limit. */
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
    const hasAuthAlert = rows.some((row) => row.authHealth && row.authHealth !== 'ok');
    // Seats always show; a seatless runner shows its host row once it reports quota or an auth alert.
    if (!this.runner?.seats?.length && !rows.some((row) => row.windows.length) && !hasAuthAlert)
      return nothing;
    return html`
      <style>
        ${quotaMeterStyles.cssText} seat-quota-rows {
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
          min-width: 0;
          overflow-wrap: anywhere;
        }
        seat-quota-rows .sq-name {
          color: ${colors.textPrimary};
          font-weight: 600;
          min-width: 72px;
        }
        seat-quota-rows .sq-email,
        seat-quota-rows .sq-empty {
          color: ${configText.muted};
        }
        seat-quota-rows .sq-state,
        seat-quota-rows .sq-auth {
          border: 1px solid ${colors.bgCardHover};
          border-radius: ${radii.sm};
          padding: 0 5px;
          color: ${colors.textSecondary};
          font-weight: 600;
        }
        seat-quota-rows .sq-row[data-state='active'] .sq-state {
          border-color: rgba(34, 197, 94, 0.45);
          background: rgba(34, 197, 94, 0.14);
          color: #4ade80;
        }
        seat-quota-rows .sq-row[data-state='cooling'] .sq-state,
        seat-quota-rows .sq-auth.warn {
          border-color: rgba(245, 158, 11, 0.5);
          background: rgba(245, 158, 11, 0.18);
          color: #fde047;
        }
        seat-quota-rows .sq-auth.fail {
          border-color: rgba(239, 68, 68, 0.5);
          background: rgba(239, 68, 68, 0.2);
          color: #ff9b9b;
        }
        seat-quota-rows .sq-window {
          flex: 1 1 220px;
          max-width: 360px;
        }
      </style>
      ${rows.map((row) => {
        const worst = tightestQuotaWindow(row.windows);
        const warning = formatAuthExpiryWarning(row.authHealth, row.loginExpiresAt, this._now);
        return html`<div
          class="sq-row"
          data-testid="seat-quota-row"
          data-seat=${row.profile}
          data-state=${row.state}
        >
          <span class="sq-name">${row.profile}</span>
          <span class="sq-state" data-testid="seat-quota-state"
            >${row.state === 'cooling' ? `cooling ${row.coolingFor ?? ''}`.trim() : row.state}</span
          >
          ${warning
            ? html`<span class="sq-auth ${warning.tone}" data-testid="seat-auth-warning"
                >${warning.label}</span
              >`
            : nothing}
          ${worst
            ? html`<span class="sq-window"
                >${worst.group ? html`<span class="sq-empty">${worst.group}</span>` : nothing}
                ${renderQuotaMeter(worst, this._now)}</span
              >`
            : html`<span class="sq-empty"
                >${maskEmailText(row.error ?? 'quota not reported')}</span
              >`}
          ${row.sampleAge
            ? html`<span class="sq-empty" data-testid="seat-quota-age"
                >read ${row.sampleAge} ago</span
              >`
            : nothing}
          ${row.email
            ? html`<span class="sq-email">${accountDisplayName(row.email)}</span>`
            : nothing}
        </div>`;
      })}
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
