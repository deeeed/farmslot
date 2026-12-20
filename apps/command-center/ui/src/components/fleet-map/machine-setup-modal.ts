import { css, html, nothing, unsafeCSS } from 'lit';

import type { ProviderRunnerAccountStatus } from '@farmslot/protocol';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import { renderRunnerAccountInventory } from '../shared/runner-account-inventory.js';

export interface MachineSetupModalParams {
  machine: string;
  runners: ProviderRunnerAccountStatus[];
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

const machineSetupModalStyles = css`
  .setup-backdrop {
    position: fixed;
    inset: 0;
    z-index: 1100;
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding: 12vh 16px 24px;
    background: rgba(0, 0, 0, 0.5);
    font-family: ${unsafeCSS(fonts.mono)};
  }
  .setup-modal {
    width: min(420px, 100%);
    max-height: min(70vh, 560px);
    overflow: auto;
    border-radius: ${unsafeCSS(radii.lg)};
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgSurface)};
    box-shadow: 0 18px 48px rgba(0, 0, 0, 0.4);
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
    color: ${unsafeCSS(colors.textMuted)};
  }
  .setup-title {
    margin: 4px 0 0;
    font-size: 14px;
    font-weight: 600;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .setup-close {
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: 4px;
    background: transparent;
    color: ${unsafeCSS(colors.textMuted)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 11px;
    padding: 3px 8px;
    cursor: pointer;
    flex-shrink: 0;
  }
  .setup-close:hover:not(:disabled) {
    color: ${unsafeCSS(colors.textPrimary)};
    border-color: ${unsafeCSS(colors.accent)};
  }
  .setup-close:disabled {
    opacity: 0.4;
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
    color: ${unsafeCSS(colors.textMuted)};
  }
  .setup-row {
    display: grid;
    grid-template-columns: 64px 1fr auto;
    gap: 8px;
    align-items: center;
    padding: 8px 8px;
    border-radius: ${unsafeCSS(radii.sm)};
  }
  .setup-row:hover {
    background: ${unsafeCSS(colors.bgCard)};
  }
  .setup-runner {
    font-weight: 600;
    font-size: 11px;
    color: ${unsafeCSS(colors.accent)};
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
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
    font-size: 10px;
    color: ${unsafeCSS(colors.textSecondary)};
    white-space: nowrap;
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
    background: rgba(34, 197, 94, 0.12);
    color: #16a34a;
    border-color: rgba(34, 197, 94, 0.35);
  }
  .setup-badge.ambient {
    background: rgba(148, 163, 184, 0.12);
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .setup-badge.off {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .setup-badge.warn {
    background: rgba(245, 158, 11, 0.12);
    color: #f59e0b;
    border-color: rgba(245, 158, 11, 0.35);
  }
  .setup-foot {
    padding: 0 16px 14px;
    font-size: 10px;
    color: ${unsafeCSS(colors.textMuted)};
    line-height: 1.35;
  }
  .setup-empty {
    display: flex;
    flex-direction: column;
    gap: 8px;
    align-items: flex-start;
    font-size: 11px;
    color: ${unsafeCSS(colors.textMuted)};
    line-height: 1.4;
    padding: 4px 0 8px;
  }
  .setup-empty-error {
    color: ${unsafeCSS(colors.statusFail)};
  }
  .setup-age {
    margin-left: 8px;
    opacity: 0.8;
  }
  .setup-foot button {
    margin-left: 8px;
  }
  .setup-loading {
    margin-left: 8px;
    font-size: 10px;
    font-weight: 400;
    letter-spacing: 0.4px;
    color: ${unsafeCSS(colors.textMuted)};
    animation: setup-loading-pulse 1.2s ease-in-out infinite;
  }
  @keyframes setup-loading-pulse {
    0%,
    100% {
      opacity: 1;
    }
    50% {
      opacity: 0.4;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .setup-age {
      margin-left: 8px;
      opacity: 0.8;
    }
    .setup-foot button {
      margin-left: 8px;
    }
    .setup-loading {
      animation: none;
    }
  }
  .setup-foot a {
    color: ${unsafeCSS(colors.accent)};
    text-decoration: none;
  }
  .setup-foot a:hover {
    text-decoration: underline;
  }
`;

function renderSetupRow(r: ProviderRunnerAccountStatus) {
  const email = r.usage?.accountEmail?.trim() || null;
  const label = r.activeLabel && r.activeLabel !== 'ambient' ? r.activeLabel : null;
  const identity = email ?? label ?? null;
  const identityTitle = [
    email,
    label ? `label: ${label}` : null,
    r.usage?.loginMethod,
    r.usage?.error,
  ]
    .filter(Boolean)
    .join(' · ');

  const quota =
    r.usage?.remainingPercent != null
      ? `${Math.round(r.usage.remainingPercent)}%`
      : r.usage?.usedPercent != null
        ? `${Math.round(r.usage.usedPercent)}% used`
        : null;

  const cooling = Boolean(r.cooling?.length);
  let badgeClass = 'off';
  let badgeText = '—';
  if (r.inventory && !r.usage && r.inventory.status === 'available') {
    badgeClass = 'ambient';
    badgeText = r.inventory.accounts.length ? 'configured' : 'no logins';
  } else if (cooling) {
    badgeClass = 'warn';
    badgeText = 'cool';
  } else if (r.status === 'bound') {
    badgeClass = 'bind';
    badgeText = 'bind';
  } else if (r.status === 'ambient' || email) {
    badgeClass = 'ambient';
    badgeText = 'ambient';
  } else if (r.status === 'error' || r.usage?.error) {
    badgeClass = 'off';
    badgeText = 'n/a';
  }

  return html`
    <div class="setup-row" data-runner=${r.runner}>
      <span class="setup-runner">${r.runner}</span>
      <span
        class="setup-identity ${identity || r.inventory?.accounts.length ? '' : 'muted'}"
        title=${identityTitle || (r.usage?.error ? r.usage.error : '')}
      >
        ${renderRunnerAccountInventory(r)}
      </span>
      <span class="setup-meta">
        ${quota ? html`<span>${quota}</span>` : nothing}
        <span class="setup-badge ${badgeClass}">${badgeText}</span>
      </span>
    </div>
  `;
}

/** Node setup, drawn in the shadow root of the machine-group that opens it. */
export function renderMachineSetupModal(params: MachineSetupModalParams) {
  const { machine, runners, actionable, onClose, onRefresh } = params;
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
      @keydown=${(e: KeyboardEvent) => {
        if (e.key === 'Escape') onClose();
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
            ? runners.map((r) => renderSetupRow(r))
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
