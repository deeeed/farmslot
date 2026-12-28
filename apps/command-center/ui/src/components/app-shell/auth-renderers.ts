import { html, nothing } from 'lit';

import { SIGN_IN_FIELD_PLACEHOLDER } from '@farmslot/protocol';

import { isDesktopClient } from '../../desktop-connection.js';
import { gateway } from '../../gateway-client.js';
import { gatewayTlsMissingHint } from '../../gateway-status-message.js';
import { reloadWindow } from '../../utils/app-shell-routing.js';
import { showSignInUsername, visibleSignInError } from '../app-shell-sign-in.js';
import {
  renderAppShellAuthStyles,
  renderAppShellNoAccessStyles,
  renderAppShellOnboardingStyles,
} from '../app-shell-styles.js';
import { renderFarmslotBrandLockup } from '../shared/brand-mark.js';
import { renderLazyView } from '../shared/lazy-view-renderer.js';

import { renderAccountControl } from './account-renderers.js';
import { applyOnboardingConnection, submitGatewayAuth } from './auth-controller.js';
import { shellLazyPanels } from './lazy-panels.js';
import type { AppShellHost } from './types.js';

function renderTlsMissingHint(gatewayUrl: string) {
  const hint = gatewayTlsMissingHint(gatewayUrl);
  return html`<div class="onboarding-error" role="status" data-testid="onboarding-tls-missing">
    ${hint.text} <a href=${hint.gatewayUiUrl}>Open gateway UI</a>
  </div>`;
}

/** The way back to another saved gateway while this one is unreachable or wants a sign-in. */
function renderGatewaySwitcher(host: AppShellHost) {
  return renderLazyView(
    shellLazyPanels,
    'gateway-switcher',
    () => html`<gateway-switcher style="margin-top:14px"></gateway-switcher>`,
    host,
  );
}

// `<lna-prompt>` below registers lazily (local-network-access-check.ts) once a
// socket is held for the user's permission.
export function renderOnboardingScreen(host: AppShellHost, embedded = false) {
  if (isDesktopClient()) {
    return html`
      ${renderAppShellOnboardingStyles(embedded)}
      <section class="onboarding-shell">
        <div class="onboarding-inner">
          <div class="onboarding-actions">
            <a href="/settings">Open connection settings</a>
          </div>
          ${renderGatewaySwitcher(host)}
        </div>
      </section>
    `;
  }
  return html`
    ${renderAppShellOnboardingStyles(embedded)}
    <section class="onboarding-shell">
      <div class="onboarding-inner">
        <div class="onboarding-hero">
          <div style="margin-bottom:14px;">${renderFarmslotBrandLockup(30, 'fs-onboarding')}</div>
          <div class="onboarding-kicker">First connection</div>
          <h1>Connect Command Center to a Farmslot gateway</h1>
          <p>
            No saved gateway connection was found in this browser. Start a local gateway, paste a
            generated connect URL, or continue manually if you already know where your gateway runs.
          </p>
          ${gateway.insecureContentBlocked ? renderTlsMissingHint(gateway.gatewayUrl) : nothing}
          <lna-prompt></lna-prompt>
        </div>

        <div class="onboarding-grid">
          <article class="onboarding-card">
            <h2>1. Install with your team setup</h2>
            <p>
              Run your team pack bootstrapper or installer on the machine that hosts your gateway
              and worker node.
            </p>
            <p>
              Already have a running gateway? Skip straight to step 3 with your connect link or
              gateway URL.
            </p>
          </article>

          <article class="onboarding-card">
            <h2>2. Start or check your gateway</h2>
            <p>On your host machine, start the local gateway and print a browser connect link.</p>
            <pre>farmslot up</pre>
            <p>
              Check the local runtime and connected nodes at any time with
              <code>farmslot doctor</code>.
            </p>
          </article>

          <article class="onboarding-card onboarding-card-wide">
            <h2>3. Connect this browser</h2>
            <p>
              Paste the connect URL from <code>farmslot up</code>, or enter an existing gateway URL
              and sign in with your gateway token or password.
            </p>
            <form
              class="onboarding-connect"
              @submit=${(event: Event) => applyOnboardingConnection(host, event)}
            >
              <input
                placeholder="https://farmslot.io/cc#connect=... or ws://localhost:7777"
                .value=${host.onboardingConnectInput}
                @input=${(event: InputEvent) => {
                  host.onboardingConnectInput = (event.target as HTMLInputElement).value;
                  host.onboardingError = '';
                }}
              />
              <button type="submit">Connect</button>
            </form>
            ${host.onboardingError
              ? html`<div class="onboarding-error">${host.onboardingError}</div>`
              : nothing}
            <div class="onboarding-actions">
              <a href="#doctor">Open doctor</a>
              <a href="#home">Continue to Home</a>
            </div>
            ${renderGatewaySwitcher(host)}
          </article>
        </div>
      </div>
    </section>
  `;
}

let askedGateway = '';

/** Once per gateway: a page opened signed out never heard which ways to sign in it offers. */
function askSignInMethods(host: AppShellHost): void {
  if (askedGateway === gateway.gatewayUrl) return;
  askedGateway = gateway.gatewayUrl;
  void import('../../utils/signed-out-request.js')
    .then(({ discoverSignInMethods }) => discoverSignInMethods())
    .then(() => host.requestUpdate())
    .catch((error: unknown) => {
      // The other sign-in fields still work, and submitting one reports an unreachable gateway.
      console.warn('Could not read the sign-in methods of this gateway', error);
      askedGateway = '';
    });
}

export function renderAuthScreen(host: AppShellHost) {
  const gatewayError = gateway.authError;
  const authError = visibleSignInError({
    attempted: host.authAttempted,
    presentedCredential: gateway.presentedSignInProof,
    localError: host.authSaveError,
    gatewayError,
  });
  if (host.connection === 'auth_required' && !gateway.signInMethods) askSignInMethods(host);
  const showUsername = showSignInUsername(
    gateway.signInMethods,
    host.authUsernameRequested,
    gatewayError?.code,
  );
  return html`
    ${renderAppShellAuthStyles(host.connection === 'connected')}
    <form
      class="${host.connection === 'connected' ? 'connection-card' : 'auth-card'}"
      @submit=${(event: Event) => void submitGatewayAuth(host, event)}
    >
      <div style="margin-bottom:14px;">${renderFarmslotBrandLockup(28, 'fs-auth')}</div>
      <div class="auth-title">
        ${host.connection === 'connected'
          ? 'Change gateway credentials'
          : 'Gateway authentication required'}
      </div>
      <div class="auth-copy">
        Sign in with your password, a pairing code, or a gateway token.
        ${isDesktopClient()
          ? 'Remembered credentials are encrypted using macOS Keychain.'
          : 'Passwords and pairing codes start an expiring device session; the password itself is never saved.'}
      </div>
      ${authError ? html`<div class="auth-error">${authError}</div>` : nothing}
      ${gateway.gitHubOrganization && !isDesktopClient()
        ? renderLazyView(
            shellLazyPanels,
            'github-sign-in',
            () => html`<github-sign-in></github-sign-in>`,
            host,
          )
        : nothing}
      ${showUsername
        ? html`<input
            class="auth-username"
            type="text"
            autocomplete="username"
            autocapitalize="none"
            spellcheck="false"
            .value=${host.authUsername}
            placeholder="Username"
            aria-label="Username"
            @input=${(event: InputEvent) => {
              host.authDraftGatewayUrl = gateway.gatewayUrl;
              host.authUsername = (event.target as HTMLInputElement).value;
            }}
          />`
        : nothing}
      <input
        class="auth-input auth-secret"
        type="password"
        autocomplete="current-password"
        .value=${host.authSecret}
        placeholder=${SIGN_IN_FIELD_PLACEHOLDER}
        aria-label=${SIGN_IN_FIELD_PLACEHOLDER}
        @input=${(event: InputEvent) => {
          host.authDraftGatewayUrl = gateway.gatewayUrl;
          host.authSecret = (event.target as HTMLInputElement).value;
        }}
      />
      ${showUsername
        ? nothing
        : html`<button
            class="auth-switch-user"
            type="button"
            @click=${() => {
              host.authUsernameRequested = true;
            }}
          >
            Sign in as another user
          </button>`}
      ${isDesktopClient()
        ? html`<label class="auth-remember">
              <input
                type="checkbox"
                .checked=${host.authRememberMe}
                @change=${(event: Event) => {
                  host.authRememberMe = (event.target as HTMLInputElement).checked;
                }}
              />
              Remember me
            </label>
            <div class="auth-copy">Uncheck to keep credentials only until you quit.</div>`
        : nothing}
      <button
        class="auth-submit"
        type="submit"
        ?disabled=${!host.authSecret.trim() || host.authSaving}
      >
        Connect
      </button>
      ${renderGatewaySwitcher(host)}
    </form>
  `;
}

export function renderNoAccessShell(host: AppShellHost) {
  return html`
    ${renderAppShellNoAccessStyles()}
    <section class="no-access-shell">
      <div class="no-access-inner">
        <p class="no-access-copy">
          This account has no workspace access. Ask your farm administrator to enroll it.
        </p>
        ${renderAuthScreen(host)} ${renderAccountControl(host)}
      </div>
    </section>
  `;
}

/** The workspace of a person without farm access: Chat, or a member's own pages. */
export function renderPersonalWorkspace(host: AppShellHost) {
  const member = host.shownWorkspaceAccess === 'member';
  return html`
    <style>
      farm-app {
        display: flex;
        flex-direction: column;
        height: 100%;
      }
      .native-header-bar {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 12px;
        padding: 12px 16px;
        border-bottom: 1px solid var(--color-border, #292933);
      }
      .native-connection {
        flex: 1;
        min-width: 0;
      }
      .native-connection summary {
        cursor: pointer;
      }
      native-session-view {
        display: flex;
        flex: 1;
        min-height: 0;
      }
    </style>
    <div class="native-header-bar">
      <details class="native-connection">
        <summary>Farmslot · ${member ? 'Account and gateway' : 'Gateway connection'}</summary>
        <p>${gateway.gatewayUrl}</p>
        ${renderAuthScreen(host)} ${renderAccountControl(host)}
      </details>
      ${member && host.route === 'native' ? html`<a href="#prs">Pull requests</a>` : nothing}
      <ui-update-pill
        .nextAsset=${host.uiUpdateNextAsset}
        .dismissedAsset=${host.uiUpdateDismissedAsset}
        @reload=${() => reloadWindow()}
        @dismiss=${() => {
          host.uiUpdateDismissedAsset = host.uiUpdateNextAsset;
        }}
      ></ui-update-pill>
    </div>
    ${member && host.route !== 'native'
      ? renderLazyView(shellLazyPanels, 'member', () => html`<member-workspace></member-workspace>`)
      : renderLazyView(
          shellLazyPanels,
          'native',
          () => html`<native-session-view></native-session-view>`,
        )}
  `;
}
