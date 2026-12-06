import type { PersonDeviceSession } from '@farmslot/protocol';
import { confirmAccountSignOut } from '@farmslot/review-dispatch';

import { isDesktopClient } from '../../desktop-connection.js';
import { retireDraftScope } from '../../draft-scopes.js';
import { gateway } from '../../gateway-client.js';
import { getEditorDrafts, getEditorDraftScopeId } from '../../resource-cache.js';
import { applyOnboardingConnectionInput } from '../../utils/app-shell-routing.js';

import { navigateShellRoute } from './navigation-controller.js';
import type { AppShellHost } from './types.js';

export async function submitGatewayAuth(host: AppShellHost, event: Event): Promise<void> {
  event.preventDefault();
  if (!host.authSecret.trim() || host.authSaving) return;
  if (host.authDraftGatewayUrl !== gateway.gatewayUrl) {
    host.authSecret = '';
    host.authUsername = '';
    host.authUsernameRequested = false;
    host.authDraftGatewayUrl = gateway.gatewayUrl;
    host.authSaveError = 'Gateway endpoint changed. Re-enter your credentials for this gateway.';
    return;
  }
  host.authSaving = true;
  host.authSaveError = '';
  host.authAttempted = true;
  try {
    // A password is sent as typed: never trimmed, and never saved by this form.
    await gateway.signIn(
      host.authSecret,
      host.authUsername.trim() || undefined,
      isDesktopClient() ? host.authRememberMe : undefined,
    );
    gateway.connect();
  } catch (error) {
    host.authSaveError = error instanceof Error ? error.message : 'Unable to save credentials.';
  } finally {
    host.authSaving = false;
  }
}

export function confirmAccountSignOutDialog(host: AppShellHost): Promise<boolean> {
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

export async function signOutAccount(host: AppShellHost): Promise<void> {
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
        navigateShellRoute('fleet');
      },
    );
  } catch (error) {
    host.authSaveError = error instanceof Error ? error.message : 'Unable to sign out.';
  } finally {
    host.signingOut = false;
    host.signOutUnsavedDrafts = 0;
  }
}

export async function loadPersonDevices(host: AppShellHost): Promise<void> {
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

export async function revokePersonDevice(
  host: AppShellHost,
  device: PersonDeviceSession,
): Promise<void> {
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

export function applyOnboardingConnection(host: AppShellHost, event: Event): void {
  event.preventDefault();
  const result = applyOnboardingConnectionInput(host.onboardingConnectInput);
  if (!result.ok) {
    host.onboardingError = result.error;
  }
}
