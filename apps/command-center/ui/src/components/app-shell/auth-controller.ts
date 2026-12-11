import { isDesktopClient } from '../../desktop-connection.js';
import { gateway } from '../../gateway-client.js';
import { applyOnboardingConnectionInput } from '../../utils/app-shell-routing.js';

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

export function applyOnboardingConnection(host: AppShellHost, event: Event): void {
  event.preventDefault();
  const result = applyOnboardingConnectionInput(host.onboardingConnectInput);
  if (!result.ok) {
    host.onboardingError = result.error;
  }
}
