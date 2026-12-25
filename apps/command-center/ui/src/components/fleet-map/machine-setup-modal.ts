import { css, html, nothing, unsafeCSS } from 'lit';

import {
  type FleetAccountSummary,
  formatAuthExpiryWarning,
  type ProviderRunnerAccountStatus,
  quotaWindowTitle,
  runnerQuotaRows,
  type SeatQuotaWindowModel,
  utilizationTone,
} from '@farmslot/protocol';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import { renderRunnerAccountInventory } from '../shared/runner-account-inventory.js';

export interface MachineSetupModalParams {
  machine: string;
  runners: ProviderRunnerAccountStatus[];
  /** Fleet-deduplicated accounts across all connected machines. */
  fleetAccounts?: FleetAccountSummary[];
  checkedAt?: string;
  /** A seat-snapshot fetch is in flight for this machine. */
  fetching: boolean;
  /** Last snapshot-fetch failure, explained in the empty state. */
  error?: string;
  /** False while the gateway is disconnected; Retry and Refresh need a live probe. */
  actionable: boolean;
  onClose: () => void;
  onRefresh: (force: boolean) => void;
}

const BAR_FILL = {
  ok: '#22c55e',
  warn: '#f59e0b',
  fail: '#ef4444',
  unknown: colors.textMuted,
} as const;

const machineSetupModalStyles = css`
  .setup-backdrop {
    position: fixed;
    inset: 0;
    z-index: 1100;
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding: 8vh 12px 24px;
    background: rgba(0, 0, 0, 0.55);
    font-family: ${unsafeCSS(fonts.mono)};
  }
  .setup-modal {
    width: min(540px, 100%);
    max-width: 100%;
    max-height: min(78vh, 640px);
    overflow-y: auto;
    overflow-x: hidden;
    border-radius: ${unsafeCSS(radii.lg)};
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgSurface)};
    box-shadow: 0 18px 48px rgba(0, 0, 0, 0.45);
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .setup-modal:focus {
    outline: none;
  }
  .setup-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.md)};
    padding: 14px 16px 10px;
    border-bottom: 1px solid ${unsafeCSS(colors.bgCard)};
  }
  .setup-kicker {
    font-size: 9px;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .setup-title {
    margin: 4px 0 0;
    font-size: 14px;
    font-weight: 600;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .setup-close {
    border: 1px solid ${unsafeCSS(colors.borderControl)};
    border-radius: 4px;
    background: transparent;
    color: ${unsafeCSS(colors.textSecondary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 11px;
    padding: 3px 8px;
    cursor: pointer;
    flex-shrink: 0;
  }
  .setup-close:hover:not(:disabled) {
    color: ${unsafeCSS(colors.textPrimary)};
    border-color: ${unsafeCSS(colors.accentHover)};
  }
  .setup-close:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
  .setup-body {
    padding: 8px 10px 12px;
  }
  .setup-section-label {
    padding: 6px 6px 4px;
    font-size: 9px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .setup-row {
    display: grid;
    grid-template-columns: 76px minmax(0, 1fr) auto;
    gap: 6px 8px;
    align-items: start;
    padding: 8px 8px;
    border-radius: ${unsafeCSS(radii.sm)};
  }
  .setup-row:hover {
    background: ${unsafeCSS(colors.bgCard)};
  }
  @media (max-width: 480px) {
    .setup-row {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  .setup-runner {
    font-weight: 600;
    font-size: 11px;
    color: ${unsafeCSS(colors.textAccent)};
  }
  .setup-identity {
    min-width: 0;
    font-size: 11px;
    color: ${unsafeCSS(colors.textPrimary)};
    overflow-wrap: anywhere;
  }
  .setup-identity.muted {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .setup-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
    flex-shrink: 0;
    font-size: 10px;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .setup-windows {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 10px;
    margin-top: 5px;
    font-size: 10px;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .setup-win {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
  }
  .setup-bar {
    display: inline-block;
    width: 56px;
    height: 6px;
    border-radius: 3px;
    background: ${unsafeCSS(colors.bgControl)};
    overflow: hidden;
    flex-shrink: 0;
  }
  .setup-bar-fill {
    display: block;
    height: 100%;
  }
  .setup-reset {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .setup-badge {
    display: inline-block;
    padding: 0 5px;
    border-radius: 3px;
    font-size: 9px;
    font-weight: 600;
    border: 1px solid transparent;
  }
  .setup-badge.bind {
    background: rgba(34, 197, 94, 0.16);
    color: #4ade80;
    border-color: rgba(34, 197, 94, 0.4);
  }
  .setup-badge.ambient {
    background: rgba(148, 163, 184, 0.14);
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .setup-badge.off {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .setup-badge.warn {
    background: rgba(245, 158, 11, 0.18);
    color: #fde047;
    border-color: rgba(245, 158, 11, 0.45);
  }
  .setup-badge.fail {
    background: rgba(239, 68, 68, 0.2);
    color: #ff9b9b;
    border-color: rgba(239, 68, 68, 0.45);
  }
  .setup-fleet-section {
    margin-top: 8px;
    padding-top: 8px;
    border-top: 1px solid ${unsafeCSS(colors.bgCard)};
  }
  .setup-fleet-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 8px;
    padding: 6px 8px;
    border-radius: ${unsafeCSS(radii.sm)};
    font-size: 10px;
    color: ${unsafeCSS(colors.textPrimary)};
    overflow-wrap: anywhere;
  }
  .setup-fleet-row:hover {
    background: ${unsafeCSS(colors.bgCard)};
  }
  .setup-fleet-machines {
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .setup-foot {
    padding: 0 16px 14px;
    font-size: 10px;
    color: ${unsafeCSS(colors.textSecondary)};
    line-height: 1.4;
  }
  .setup-empty {
    display: flex;
    flex-direction: column;
    gap: 8px;
    align-items: flex-start;
    font-size: 11px;
    color: ${unsafeCSS(colors.textSecondary)};
    line-height: 1.4;
    padding: 4px 0 8px;
  }
  .setup-empty-error {
    color: ${unsafeCSS(colors.textDanger)};
  }
  .setup-age {
    margin-left: 8px;
  }
  .setup-foot button {
    margin-left: 8px;
  }
  .setup-loading {
    margin-left: 8px;
    font-size: 10px;
    font-weight: 400;
    letter-spacing: 0.4px;
    color: ${unsafeCSS(colors.textSecondary)};
    animation: setup-loading-pulse 1.2s ease-in-out infinite;
  }
  @keyframes setup-loading-pulse {
    0%,
    100% {
      opacity: 1;
    }
    50% {
      opacity: 0.45;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .setup-loading {
      animation: none;
    }
  }
  .setup-foot a {
    color: ${unsafeCSS(colors.textAccent)};
    text-decoration: none;
  }
  .setup-foot a:hover {
    text-decoration: underline;
  }
`;

function renderUtilizationBar(window: SeatQuotaWindowModel) {
  const used = window.used ?? 0;
  const tone = utilizationTone(window.used);
  return html`
    <span class="setup-win" data-window=${window.label}>
      <span>${quotaWindowTitle(window)}</span>
      <span
        class="setup-bar"
        role="meter"
        aria-label="${quotaWindowTitle(window)} utilization"
        aria-valuenow=${used}
        aria-valuemin="0"
        aria-valuemax="100"
      >
        <span class="setup-bar-fill" style="width:${used}%;background:${BAR_FILL[tone]}"></span>
      </span>
      <span>${window.used === null ? 'n/a' : `${window.used}%`}</span>
      ${window.resetIn ? html`<span class="setup-reset">resets ${window.resetIn}</span>` : nothing}
    </span>
  `;
}

function setupRowBadge(
  r: ProviderRunnerAccountStatus,
  cooling: boolean,
  email: string | null,
): { badgeClass: string; badgeText: string } {
  if (r.inventory && !r.usage && r.inventory.status === 'available') {
    return {
      badgeClass: 'ambient',
      badgeText: r.inventory.accounts.length ? 'configured' : 'no logins',
    };
  }
  if (cooling) return { badgeClass: 'warn', badgeText: 'cool' };
  if (r.status === 'bound') return { badgeClass: 'bind', badgeText: 'bind' };
  if (r.status === 'ambient' || email) return { badgeClass: 'ambient', badgeText: 'ambient' };
  if (r.status === 'error' || r.usage?.error) return { badgeClass: 'off', badgeText: 'n/a' };
  return { badgeClass: 'off', badgeText: '—' };
}

function renderSetupRow(r: ProviderRunnerAccountStatus, nowMs: number) {
  const email = r.usage?.accountEmail?.trim() || null;
  const label = r.activeLabel && r.activeLabel !== 'ambient' ? r.activeLabel : null;
  const identity = email ?? label ?? null;
  const rows = runnerQuotaRows(r, nowMs);
  const windows = rows.flatMap((row) => row.windows);
  const authWarning =
    rows
      .map((row) => formatAuthExpiryWarning(row.authHealth, row.loginExpiresAt, nowMs))
      .find((item) => item !== null) ??
    formatAuthExpiryWarning(r.usage?.authHealth, r.usage?.loginExpiresAt, nowMs);
  const identityTitle = [
    email,
    label ? `label: ${label}` : null,
    r.usage?.loginMethod,
    r.usage?.loginExpiresAt ? `login expires: ${r.usage.loginExpiresAt}` : null,
    r.usage?.error,
  ]
    .filter(Boolean)
    .join(' · ');

  const cooling = Boolean(r.cooling?.length) || rows.some((row) => row.state === 'cooling');
  const { badgeClass, badgeText } = setupRowBadge(r, cooling, email);

  return html`
    <div class="setup-row" data-runner=${r.runner}>
      <span class="setup-runner">${r.runner}</span>
      <span
        class="setup-identity ${identity || r.inventory?.accounts.length ? '' : 'muted'}"
        title=${identityTitle || r.usage?.error || ''}
      >
        ${renderRunnerAccountInventory(r)}
        ${windows.length
          ? html`<div class="setup-windows" data-testid="setup-quota-windows">
              ${windows.map(renderUtilizationBar)}
            </div>`
          : nothing}
      </span>
      <span class="setup-meta">
        ${authWarning
          ? html`<span class="setup-badge ${authWarning.tone}" data-testid="setup-auth-warning"
              >${authWarning.label}</span
            >`
          : nothing}
        <span class="setup-badge ${badgeClass}">${badgeText}</span>
      </span>
    </div>
  `;
}

function renderFleetAccountsSection(fleetAccounts: readonly FleetAccountSummary[], nowMs: number) {
  if (!fleetAccounts.length) return nothing;
  return html`
    <div class="setup-fleet-section" data-testid="setup-fleet-accounts">
      <div class="setup-section-label">Fleet accounts (deduplicated)</div>
      ${fleetAccounts.map((acct) => {
        const warning = formatAuthExpiryWarning(acct.authHealth, acct.loginExpiresAt, nowMs);
        return html`
          <div class="setup-fleet-row" data-testid="setup-fleet-account-row">
            <span class="setup-runner">${acct.runner}</span>
            <span>${acct.email ?? acct.key}</span>
            <span class="setup-fleet-machines">(${acct.machines.join(', ')})</span>
            ${warning
              ? html`<span class="setup-badge ${warning.tone}">${warning.label}</span>`
              : nothing}
            ${acct.cooling
              ? html`<span class="setup-badge warn"
                  >${acct.coolingFor ? `fenced ${acct.coolingFor}` : 'fenced'}</span
                >`
              : nothing}
            ${acct.windows.map(renderUtilizationBar)}
          </div>
        `;
      })}
    </div>
  `;
}

/** Node setup, drawn in the shadow root of the machine-group that opens it, which owns Escape. */
export function renderMachineSetupModal(params: MachineSetupModalParams) {
  const { machine, runners, fleetAccounts = [], actionable, onClose, onRefresh } = params;
  const nowMs = Date.now();
  return html`
    <style>
      ${machineSetupModalStyles.cssText}
    </style>
    <div
      class="setup-backdrop"
      data-testid="machine-accounts-panel"
      role="presentation"
      @click=${(e: Event) => {
        e.stopPropagation();
        onClose();
      }}
    >
      <section
        class="setup-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Node setup for ${machine}"
        tabindex="-1"
        @click=${(e: Event) => e.stopPropagation()}
      >
        <header class="setup-head">
          <div>
            <div class="setup-kicker">Node setup</div>
            <h2 class="setup-title">${machine}</h2>
          </div>
          <button type="button" class="setup-close" @click=${onClose}>Close</button>
        </header>
        <div class="setup-body">
          <div class="setup-section-label">
            Runner accounts
            ${params.fetching
              ? html`<span class="setup-loading" data-testid="machine-accounts-loading"
                  >querying node…</span
                >`
              : nothing}
          </div>
          ${runners.length
            ? runners.map((r) => renderSetupRow(r, nowMs))
            : params.fetching
              ? html`<div class="setup-empty" data-testid="machine-accounts-empty">
                  Querying the node for runner accounts…
                </div>`
              : html`<div class="setup-empty" data-testid="machine-accounts-empty">
                  No provider-account snapshot for <strong>${machine}</strong> yet.
                  ${params.error
                    ? html`<div class="setup-empty-error">Last fetch failed: ${params.error}</div>`
                    : html`<div>
                        Usual cause: the machine's node service is not connected, so runner accounts
                        cannot be probed.
                      </div>`}
                  <button
                    type="button"
                    class="setup-close"
                    ?disabled=${!actionable}
                    @click=${() => onRefresh(false)}
                  >
                    Retry
                  </button>
                </div>`}
          ${renderFleetAccountsSection(fleetAccounts, nowMs)}
        </div>
        <div class="setup-foot">
          Default host configuration; running sessions may use other accounts. Identity and quota
          are shown only when reported by the runner or usage provider.
          <a href="#config/${machine}">Machine config →</a>
          ${params.checkedAt
            ? html`<span class="setup-age"
                >snapshot ${new Date(params.checkedAt).toLocaleTimeString()}</span
              >`
            : nothing}
          <button
            type="button"
            class="setup-close"
            data-testid="machine-accounts-refresh"
            ?disabled=${!actionable}
            @click=${() => onRefresh(true)}
          >
            Refresh
          </button>
        </div>
      </section>
    </div>
  `;
}
