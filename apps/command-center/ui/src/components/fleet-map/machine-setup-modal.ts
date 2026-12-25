import { html, nothing } from 'lit';

import {
  type FleetAccountSummary,
  formatAuthExpiryWarning,
  type ProviderRunnerAccountStatus,
  quotaWindowTitle,
  runnerQuotaRows,
  type SeatQuotaRowModel,
  type SeatQuotaWindowModel,
  utilizationTone,
} from '@farmslot/protocol';

import './machine-setup-bulk-switch.js';

import { colors } from '../../styles/theme-tokens.js';
import { renderRunnerAccountInventory } from '../shared/runner-account-inventory.js';

import { machineSetupModalStyles } from './machine-setup-modal-styles.js';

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

function renderSeatBreakdown(rows: readonly SeatQuotaRowModel[], nowMs: number) {
  if (rows.length <= 1) {
    const windows = rows[0]?.windows ?? [];
    return windows.length
      ? html`<div class="setup-windows" data-testid="setup-quota-windows">
          ${windows.map(renderUtilizationBar)}
        </div>`
      : nothing;
  }
  return html`
    <div data-testid="setup-quota-windows">
      ${rows.map((seat) => {
        const seatWarning = formatAuthExpiryWarning(seat.authHealth, seat.loginExpiresAt, nowMs);
        return html`
          <div class="setup-seat-block" data-testid="setup-seat-row" data-seat=${seat.profile}>
            <div class="setup-seat-head">
              <strong>${seat.profile}</strong>
              ${seat.email ? html`<span class="setup-reset">${seat.email}</span>` : nothing}
              ${seatWarning
                ? html`<span class="setup-badge ${seatWarning.tone}">${seatWarning.label}</span>`
                : nothing}
              ${seat.state === 'cooling'
                ? html`<span class="setup-badge warn"
                    >${seat.coolingFor ? `cool ${seat.coolingFor}` : 'cool'}</span
                  >`
                : nothing}
            </div>
            ${seat.windows.length
              ? html`<div class="setup-windows">${seat.windows.map(renderUtilizationBar)}</div>`
              : nothing}
          </div>
        `;
      })}
    </div>
  `;
}

function renderSetupRow(r: ProviderRunnerAccountStatus, nowMs: number) {
  const email = r.usage?.accountEmail?.trim() || null;
  const label = r.activeLabel && r.activeLabel !== 'ambient' ? r.activeLabel : null;
  const identity = email ?? label ?? null;
  const rows = runnerQuotaRows(r, nowMs);
  const authWarning =
    rows.length <= 1
      ? (rows
          .map((row) => formatAuthExpiryWarning(row.authHealth, row.loginExpiresAt, nowMs))
          .find((item) => item !== null) ??
        formatAuthExpiryWarning(r.usage?.authHealth, r.usage?.loginExpiresAt, nowMs))
      : null;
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
        ${renderRunnerAccountInventory(r)} ${renderSeatBreakdown(rows, nowMs)}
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
          <machine-setup-bulk-switch
            .machine=${machine}
            .runners=${runners}
            ?actionable=${actionable}
          ></machine-setup-bulk-switch>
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
