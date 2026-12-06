import { html, nothing } from 'lit';

import { ACCOUNT_SESSION_CONTROL, personSessionCaption } from '@farmslot/protocol';
import { accountSignOutConfirmation } from '@farmslot/review-dispatch';

import { gateway } from '../../gateway-client.js';
import { dismissDeletedDraftNotice, getDeletedDraftCount } from '../../resource-cache.js';

import { loadPersonDevices, revokePersonDevice, signOutAccount } from './auth-controller.js';
import type { AppShellHost } from './types.js';

/** Drafts rule 6: a principal change deleted the previous account's unsaved drafts. */
export function renderDraftNotice() {
  const deleted = getDeletedDraftCount();
  return deleted
    ? html`<div
        class="fa-draft-notice"
        role="status"
        data-testid="drafts-deleted-notice"
        data-count=${deleted}
      >
        ${deleted} unsaved ${deleted === 1 ? 'edit' : 'edits'} from the previous account
        ${deleted === 1 ? 'was' : 'were'} deleted.
        <button @click=${() => dismissDeletedDraftNotice()}>Dismiss</button>
      </div>`
    : nothing;
}

function renderAccountControlStyles(sidebarExpanded: boolean, sidebarWidth: number) {
  return html`<style>
    .fa-account-menu summary {
      list-style: none;
      cursor: pointer;
      color: var(--color-text-muted, #92929f);
      font-size: 18px;
      padding: 8px;
    }
    .fa-account-menu summary::-webkit-details-marker {
      display: none;
    }
    .fa-account-options {
      position: fixed;
      bottom: 16px;
      left: ${sidebarExpanded ? sidebarWidth + 8 : 56}px;
      z-index: 100;
      min-width: 200px;
      padding: 14px;
      border: 1px solid var(--color-border, #393945);
      border-radius: 8px;
      background: var(--color-bg-surface, #181820);
      color: var(--color-text-primary, #e8e8ee);
      box-shadow: 0 8px 24px #0005;
    }
    .fa-account-options p {
      font-size: 12px;
      margin: 0 0 10px;
    }
    .fa-account-options button,
    .fa-account-confirm button {
      background: transparent;
      color: inherit;
      border: 1px solid var(--color-border, #494955);
      border-radius: 6px;
      padding: 6px 10px;
      cursor: pointer;
    }
    .fa-account-confirm {
      margin: auto;
      max-width: 360px;
      padding: 24px;
      background: var(--color-bg-surface, #181820);
      color: var(--color-text-primary, #e8e8ee);
      border: 1px solid var(--color-border, #494955);
      border-radius: 10px;
    }
    .fa-account-confirm::backdrop {
      background: #0009;
    }
    .fa-draft-notice {
      position: fixed;
      right: 12px;
      bottom: 8px;
      z-index: 200;
      padding: 6px 10px;
      border: 1px solid #70551e;
      border-radius: 4px;
      background: #241d10;
      color: #f2cf83;
      font-size: 12px;
    }
    .fa-account-confirm h2 {
      margin: 0;
      font-size: 18px;
    }
    .fa-account-confirm p {
      font-size: 14px;
      line-height: 1.5;
    }
    .fa-account-confirm form {
      display: flex;
      gap: 8px;
      justify-content: flex-end;
    }
    .fa-account-confirm button[value='sign-out'] {
      color: #f59b98;
    }
  </style>`;
}

function renderSignedInDevicesSection(host: AppShellHost) {
  if (!gateway.personSession) return nothing;
  return html`
    <button
      data-testid="signed-in-devices"
      ?disabled=${host.devicesLoading}
      @click=${() => void loadPersonDevices(host)}
    >
      Signed-in devices
    </button>
    ${host.personDevices?.map(
      (device) =>
        html`<div data-testid="signed-in-device">
          <p>
            ${personSessionCaption(device)}${device.id === gateway.personSession?.id
              ? ' · This device'
              : ''}
          </p>
          ${device.revokedAt
            ? html`<span>Signed out</span>`
            : html`<button
                data-testid="revoke-device"
                @click=${() => void revokePersonDevice(host, device)}
              >
                Sign out ${device.deviceName}…
              </button>`}
        </div>`,
    )}
    ${host.devicesError ? html`<p role="alert">${host.devicesError}</p>` : nothing}
  `;
}

function renderAccountSignOutDialog(
  host: AppShellHost,
  confirmation: ReturnType<typeof accountSignOutConfirmation>,
) {
  return html`
    <dialog
      class="fa-account-confirm"
      data-testid="account-sign-out-confirmation"
      aria-labelledby="sign-out-title"
    >
      <h2 id="sign-out-title">
        ${host.revokeTarget ? `Sign out ${host.revokeTarget.deviceName}?` : confirmation.title}
      </h2>
      <p>${confirmation.message}</p>
      ${confirmation.drafts
        ? html`<p
            data-testid="account-sign-out-drafts"
            data-count=${host.revokeTarget ? 0 : host.signOutUnsavedDrafts}
          >
            ${confirmation.drafts}
          </p>`
        : nothing}
      <form method="dialog">
        <button value="cancel" autofocus data-testid="account-sign-out-cancel">
          ${confirmation.cancel}
        </button>
        <button value="sign-out" data-testid="account-sign-out-confirm">
          ${confirmation.confirm}
        </button>
      </form>
    </dialog>
  `;
}

export function renderAccountControl(host: AppShellHost) {
  // Revoking another device leaves this device's drafts alone.
  const confirmation = accountSignOutConfirmation(
    'Command Center',
    host.revokeTarget ? 0 : host.signOutUnsavedDrafts,
  );
  return html`
    ${renderAccountControlStyles(host._sidebarExpanded, host._sidebarWidth)}
    <details class="fa-account-menu">
      <summary class="fa-nav-btn" aria-label="Account" title="Account" data-testid="account-menu">
        ⋯
      </summary>
      <div class="fa-account-options">
        <p>${personSessionCaption(gateway.personSession) || 'Account'}</p>
        <button
          type="button"
          data-testid="account-sign-out"
          ?disabled=${host.signingOut}
          title=${ACCOUNT_SESSION_CONTROL.description}
          @click=${() => void signOutAccount(host)}
        >
          Sign out…
        </button>
        ${renderSignedInDevicesSection(host)}
        ${host.authSaveError ? html`<p role="alert">${host.authSaveError}</p>` : nothing}
      </div>
    </details>
    ${renderAccountSignOutDialog(host, confirmation)}
  `;
}
