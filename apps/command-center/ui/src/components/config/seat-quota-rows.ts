import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type FleetAccountSummary,
  formatAuthExpiryWarning,
  type ProviderRunnerAccountStatus,
  quotaWindowTitle,
  runnerQuotaRows,
  type SeatQuotaWindowModel,
  utilizationTone,
} from '@farmslot/protocol';

import { colors, fonts, radii } from '../../styles/theme-tokens.js';

import { configText } from './config-contrast.js';

const TICK_MS = 30_000;

const FILL = {
  ok: '#22c55e',
  warn: '#f59e0b',
  fail: '#ef4444',
  unknown: colors.textMuted,
} as const;

function fill(used: number | null): string {
  return FILL[utilizationTone(used)];
}

function renderWindow(window: SeatQuotaWindowModel) {
  const used = window.used ?? 0;
  return html`<span
    class="sq-window"
    data-window=${window.kind}
    data-window-label=${window.label}
    style="display:inline-flex;align-items:center;gap:5px"
  >
    <span class="sq-label">${quotaWindowTitle(window)}</span>
    <span
      class="sq-bar"
      role="meter"
      aria-label="${quotaWindowTitle(window)} utilization"
      aria-valuenow=${used}
      aria-valuemin="0"
      aria-valuemax="100"
      style="display:inline-block;width:64px;height:6px;border-radius:3px;background:${colors.bgControl};overflow:hidden;flex-shrink:0"
      ><span
        class="sq-fill"
        style="display:block;height:100%;width:${used}%;background:${fill(window.used)}"
      ></span
    ></span>
    <span class="sq-pct">${window.used === null ? 'n/a' : `${window.used}% used`}</span>
    ${window.resetIn
      ? html`<span class="sq-reset" data-testid="seat-quota-reset">resets ${window.resetIn}</span>`
      : nothing}
  </span>`;
}

/** Quota rows for one runner: 5h/7d utilization bars, auth expiry warnings, live resets, active/cooling. */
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
          min-width: 0;
          overflow-wrap: anywhere;
        }
        seat-quota-rows .sq-name {
          color: ${colors.textPrimary};
          font-weight: 600;
          min-width: 72px;
        }
        seat-quota-rows .sq-email,
        seat-quota-rows .sq-empty,
        seat-quota-rows .sq-reset {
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
          display: inline-flex;
          align-items: center;
          gap: 5px;
        }
        seat-quota-rows .sq-bar {
          display: inline-block;
          width: 64px;
          height: 6px;
          border-radius: 3px;
          background: ${colors.bgControl};
          overflow: hidden;
        }
        seat-quota-rows .sq-fill {
          display: block;
          height: 100%;
        }
      </style>
      ${rows.map((row) => {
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
          ${row.windows.length
            ? row.windows.map(renderWindow)
            : html`<span class="sq-empty">${row.error ?? 'quota not reported'}</span>`}
          ${row.sampleAge
            ? html`<span class="sq-empty" data-testid="seat-quota-age"
                >read ${row.sampleAge} ago</span
              >`
            : nothing}
          ${row.email ? html`<span class="sq-email">${row.email}</span>` : nothing}
        </div>`;
      })}
    `;
  }
}

/** One row per seat, plus the host login's windows (e.g. Antigravity's model pools). */
export function renderRunnerQuota(runner: ProviderRunnerAccountStatus) {
  return html`<seat-quota-rows .runner=${runner}></seat-quota-rows>`;
}

/** Fleet-deduplicated summary rows rendered inside ConfigPanel's runner accounts card. */
export function renderFleetAccountsSummary(
  accounts: readonly FleetAccountSummary[],
  nowMs = Date.now(),
) {
  if (!accounts.length) return nothing;
  return html`
    <div class="cp-info-row" data-testid="config-fleet-accounts">
      <span class="cp-info-label">Fleet accounts</span>
      <span class="cp-info-value">
        ${accounts.map((acct) => {
          const warning = formatAuthExpiryWarning(acct.authHealth, acct.loginExpiresAt, nowMs);
          return html`
            <div
              style="display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;padding:2px 0;font-family:${fonts.mono};font-size:${fonts.sizeXs};overflow-wrap:anywhere"
              data-testid="config-fleet-account-row"
            >
              <strong style="color:${colors.textAccent}">${acct.runner}</strong>
              <span>${acct.email ?? acct.key}</span>
              <span style="color:${configText.muted}">(${acct.machines.join(', ')})</span>
              ${warning
                ? html`<span
                    style="padding:0 5px;border-radius:3px;font-weight:600;border:1px solid ${warning.tone ===
                    'fail'
                      ? 'rgba(239,68,68,0.5);background:rgba(239,68,68,0.2);color:#ff9b9b'
                      : 'rgba(245,158,11,0.5);background:rgba(245,158,11,0.18);color:#fde047'}"
                    >${warning.label}</span
                  >`
                : nothing}
              ${acct.cooling
                ? html`<span
                    style="padding:0 5px;border-radius:3px;font-weight:600;border:1px solid rgba(245,158,11,0.5);background:rgba(245,158,11,0.18);color:#fde047"
                    >${acct.coolingFor ? `fenced ${acct.coolingFor}` : 'fenced'}</span
                  >`
                : nothing}
              ${acct.windows.map(renderWindow)}
            </div>
          `;
        })}
      </span>
    </div>
  `;
}

declare global {
  interface HTMLElementTagNameMap {
    'seat-quota-rows': SeatQuotaRows;
  }
}
