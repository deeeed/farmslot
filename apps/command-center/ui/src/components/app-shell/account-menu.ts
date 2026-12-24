// Account menu body, sign-out confirmation and device list. Loaded on demand through
// `shellLazyPanels` so it stays out of the cold-start bundle; the summary button stays eager.
import { html, nothing } from 'lit';

import {
  ACCOUNT_SESSION_CONTROL,
  type PersonDeviceSession,
  personSessionCaption,
} from '@farmslot/protocol';
import { accountSignOutConfirmation, confirmAccountSignOut } from '@farmslot/review-dispatch';

import './github-account-link.js';

import { retireDraftScope } from '../../draft-scopes.js';
import { gateway } from '../../gateway-client.js';
import { getEditorDrafts, getEditorDraftScopeId } from '../../resource-cache.js';

import { accountOverlayInset } from './account-overlay-position.js';
import { navigateShellRoute } from './navigation-controller.js';
import type { AppShellHost } from './types.js';

function confirmAccountSignOutDialog(host: AppShellHost): Promise<boolean> {
  const dialog = host.querySelector<HTMLDialogElement>(
    '[data-testid="account-sign-out-confirmation"]',
  );
  if (!dialog) throw new Error('Sign-out confirmation is unavailable.');
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'sign-out'), {
      once: true,
    });
    dialog.returnValue = '';
    dialog.showModal();
  });
}

async function signOutAccount(host: AppShellHost): Promise<void> {
  if (host.signingOut) return;
  host.signingOut = true;
  host.authSaveError = '';
  try {
    const scopeId = getEditorDraftScopeId();
    const drafts = scopeId ? await getEditorDrafts() : undefined;
    host.signOutUnsavedDrafts = scopeId && drafts ? await drafts.countUnsaved(scopeId) : 0;
    await confirmAccountSignOut(
      () => confirmAccountSignOutDialog(host),
      async () => {
        // Drafts rule 6: the confirmation named the unsaved count; signing out deletes them,
        // and the scope takes no draft until a connection opened after the sign-out.
        if (scopeId && drafts) await retireDraftScope(drafts, scopeId, () => gateway.signOut());
        else await gateway.signOut();
        host.authSecret = '';
        host.pairingOpen = false;
        host.pairingQrDataUrl = '';
        host.pairingPayload = null;
        host.pairingLinkStatus = '';
        navigateShellRoute('home');
      },
    );
  } catch (error) {
    host.authSaveError = error instanceof Error ? error.message : 'Unable to sign out.';
  } finally {
    host.signingOut = false;
    host.signOutUnsavedDrafts = 0;
  }
}

async function loadPersonDevices(host: AppShellHost): Promise<void> {
  host.devicesLoading = true;
  host.devicesError = '';
  try {
    host.personDevices = await gateway.signedInDevices();
  } catch (error) {
    host.devicesError =
      error instanceof Error ? error.message : 'Unable to load signed-in devices.';
  } finally {
    host.devicesLoading = false;
  }
}

async function revokePersonDevice(host: AppShellHost, device: PersonDeviceSession): Promise<void> {
  host.revokeTarget = device;
  await host.updateComplete;
  try {
    await confirmAccountSignOut(
      () => confirmAccountSignOutDialog(host),
      async () => {
        await gateway.revokeDevice(device.id);
        host.personDevices = null;
        if (gateway.connectionState === 'connected') await loadPersonDevices(host);
      },
    );
  } catch (error) {
    host.devicesError = error instanceof Error ? error.message : 'Unable to sign out that device.';
  } finally {
    host.revokeTarget = null;
  }
}

function renderAccountMenuStyles(host: AppShellHost) {
  return html`<style>
    .fa-account-options {
      position: fixed;
      bottom: 16px;
      ${accountOverlayInset(host, 200)}
      z-index: 100;
      padding: 14px;
      border: 1px solid var(--color-border, #393945);
      border-radius: 8px;
      background: var(--color-bg-surface, #181820);
      color: var(--color-text-primary, #e8e8ee);
      box-shadow: 0 8px 24px #0005;
      /* Device names are hostnames: break a long unbroken one rather than run off screen. */
      overflow-wrap: anywhere;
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
      overflow-wrap: anywhere;
    }
    .fa-account-confirm::backdrop {
      background: #0009;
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

export function renderAccountMenu(host: AppShellHost) {
  // Revoking another device leaves this device's drafts alone.
  const confirmation = accountSignOutConfirmation(
    'Command Center',
    host.revokeTarget ? 0 : host.signOutUnsavedDrafts,
  );
  return html`
    ${renderAccountMenuStyles(host)}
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
      <github-account-link></github-account-link>
      ${renderSignedInDevicesSection(host)}
      ${host.authSaveError ? html`<p role="alert">${host.authSaveError}</p>` : nothing}
    </div>
    ${renderAccountSignOutDialog(host, confirmation)}
  `;
}
