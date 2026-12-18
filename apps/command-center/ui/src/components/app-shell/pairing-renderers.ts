import { html, nothing } from 'lit';

import {
  buildGatewayPairingLink,
  COMPANION_APP_SCHEMES,
  type CompanionAppScheme,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';

import { companionInstallLinks } from './companion-links.js';
import {
  closePairingPanel,
  copyPairingText,
  createCompanionPairing,
  invalidatePairingQr,
  revokePairingCredential,
  setPairingTargetSelected,
} from './pairing-controller.js';
import { renderPairingPanelStyles } from './pairing-styles.js';
import { type AppShellHost, COMPANION_BUILD_LABELS } from './types.js';

function renderPairingDetectedTargets(host: AppShellHost) {
  if (!host.pairingDetectedTargets.length) return '';
  return html`
    <div class="pairing-detected">
      <span>Detected profiles</span>
      ${host.pairingDetectedTargets.map(
        (target) => html`
          <label class="pairing-detected-row">
            <input
              type="checkbox"
              .checked=${host.pairingSelectedTargetUrls.includes(target.gatewayUrl)}
              @change=${(event: Event) =>
                setPairingTargetSelected(
                  host,
                  target.gatewayUrl,
                  (event.target as HTMLInputElement).checked,
                )}
            />
            <span>
              <strong>${target.profileName}</strong>
              <code>${target.gatewayUrl}</code>
            </span>
          </label>
        `,
      )}
    </div>
  `;
}

function renderPairingStatusGrid(host: AppShellHost) {
  return html`
    <div class="pairing-status-grid">
      <div>
        <span>Status</span>
        <strong
          >${host.connection}${host.connection === 'connected' && !host.hydrated
            ? ' / hydrating'
            : ''}</strong
        >
      </div>
      <div>
        <span>Browser gateway</span>
        <strong>${gateway.gatewayUrl}</strong>
      </div>
      <div>
        <span>Browser auth</span>
        <strong
          >${gateway.authCredentialKind === 'none' ? 'none' : gateway.authCredentialKind}</strong
        >
      </div>
    </div>
  `;
}

function renderPairingPrincipalAccess(host: AppShellHost) {
  const activeGroups = host.pairingManagedPrincipals
    .map((principal) => ({
      principal,
      credentials: host.pairingCredentials.filter(
        (credential) => credential.principalId === principal.id && !credential.revokedAt,
      ),
    }))
    .filter(({ credentials }) => credentials.length > 0);

  return html`
    <details class="pairing-access">
      <summary>Principal access</summary>
      <div class="pairing-copy">
        Revoke a device credential without deleting its audit record. The principal remains
        available for a future pairing.
      </div>
      <div class="pairing-access-list">
        ${activeGroups.map(
          ({ principal, credentials }) => html`
            <div class="pairing-access-principal">
              <div class="pairing-access-heading">
                <strong>${principal.subject.displayName}</strong>
                <span
                  >${principal.roles.map((binding) => binding.role).join(', ') || 'no role'}</span
                >
              </div>
              ${credentials.map(
                (credential) => html`
                  <div class="pairing-access-credential">
                    <span>
                      <strong>${credential.displayName}</strong>
                      <code>${credential.id} · ${credential.origin}</code>
                    </span>
                    <button
                      type="button"
                      ?disabled=${Boolean(host.pairingAccessBusyCredentialId)}
                      @click=${() => void revokePairingCredential(host, credential)}
                    >
                      ${host.pairingAccessBusyCredentialId === credential.id
                        ? 'Revoking…'
                        : 'Revoke'}
                    </button>
                  </div>
                `,
              )}
            </div>
          `,
        )}
        ${activeGroups.length > 0
          ? nothing
          : html`<div class="pairing-empty">No active credentials.</div>`}
      </div>
    </details>
  `;
}

function renderPairingExistingPrincipalFields(host: AppShellHost) {
  if (host.pairingAuthorityKind !== 'existing-principal') return '';
  return html`
    <label class="pairing-label" for="pairing-existing-principal-id">Existing principal</label>
    <select
      id="pairing-existing-principal-id"
      class="pairing-input"
      data-testid="pairing-existing-principal-id"
      .value=${host.pairingExistingPrincipalId}
      @change=${(event: Event) => {
        host.pairingExistingPrincipalId = (event.target as HTMLSelectElement).value;
        invalidatePairingQr(host);
      }}
    >
      <option value="">Select a principal…</option>
      ${host.pairingExistingPrincipals.map(
        (principal) => html`
          <option value=${principal.id}>
            ${principal.subject.displayName} · ${principal.id} ·
            ${principal.roles.map((binding) => binding.role).join(', ')}
          </option>
        `,
      )}
    </select>
    ${host.pairingPrincipalStatus
      ? html`<div class="pairing-copy">${host.pairingPrincipalStatus}</div>`
      : ''}
  `;
}

function renderPairingNewServiceFields(host: AppShellHost) {
  if (host.pairingAuthorityKind !== 'new-service-principal') return '';
  return html`
    <label class="pairing-label" for="pairing-new-service-name">New service principal name</label>
    <input
      id="pairing-new-service-name"
      class="pairing-input"
      data-testid="pairing-new-service-name"
      .value=${host.pairingNewServiceName}
      @input=${(event: InputEvent) => {
        host.pairingNewServiceName = (event.target as HTMLInputElement).value;
        invalidatePairingQr(host);
      }}
    />
    <div class="pairing-label">New service principal role</div>
    <div class="pairing-copy" role="radiogroup" aria-label="New service principal role">
      <label>
        <input
          type="radio"
          name="pairing-new-service-role"
          data-testid="pairing-new-service-role-operator"
          .checked=${host.pairingNewServiceRole === 'operator'}
          @change=${() => {
            host.pairingNewServiceRole = 'operator';
            invalidatePairingQr(host);
          }}
        />
        Operator
      </label>
      <label>
        <input
          type="radio"
          name="pairing-new-service-role"
          data-testid="pairing-new-service-role-admin"
          .checked=${host.pairingNewServiceRole === 'admin'}
          @change=${() => {
            host.pairingNewServiceRole = 'admin';
            invalidatePairingQr(host);
          }}
        />
        Admin
      </label>
    </div>
  `;
}

function isSingleOwnerPairingDefault(host: AppShellHost): boolean {
  return (
    host.pairingExistingPrincipals.length === 1 &&
    host.pairingAuthorityKind === 'existing-principal' &&
    host.pairingExistingPrincipalId === host.pairingExistingPrincipals[0]!.id
  );
}

function renderPairingAuthorityFields(host: AppShellHost) {
  return html`
    <div class="pairing-label">Pairing authority</div>
    <div class="pairing-copy" role="radiogroup" aria-label="Pairing authority">
      <label>
        <input
          type="radio"
          name="pairing-authority"
          data-testid="pairing-authority-existing-principal"
          .checked=${host.pairingAuthorityKind === 'existing-principal'}
          @change=${() => {
            host.pairingAuthorityKind = 'existing-principal';
            invalidatePairingQr(host);
          }}
        />
        Use an existing principal
      </label>
      <label>
        <input
          type="radio"
          name="pairing-authority"
          data-testid="pairing-authority-new-service"
          .checked=${host.pairingAuthorityKind === 'new-service-principal'}
          @change=${() => {
            host.pairingAuthorityKind = 'new-service-principal';
            invalidatePairingQr(host);
          }}
        />
        Create a new service principal
      </label>
    </div>
    ${renderPairingExistingPrincipalFields(host)} ${renderPairingNewServiceFields(host)}
  `;
}

function renderPairingAuthoritySection(host: AppShellHost) {
  if (isSingleOwnerPairingDefault(host)) {
    return html`
      <details class="pairing-authority-advanced" data-testid="pairing-authority-advanced">
        <summary>Advanced: pairing authority</summary>
        ${renderPairingAuthorityFields(host)}
      </details>
    `;
  }
  return renderPairingAuthorityFields(host);
}

function renderPairingCustomTargets(host: AppShellHost) {
  return html`
    <label class="pairing-target-toggle">
      <input
        type="checkbox"
        .checked=${host.pairingIncludeLanGateway}
        @change=${(event: Event) => {
          host.pairingSelectionTouched = true;
          host.pairingIncludeLanGateway = (event.target as HTMLInputElement).checked;
          invalidatePairingQr(host);
        }}
      />
      Include custom LAN profile
    </label>
    <label class="pairing-label" for="pairing-lan-gateway-url">LAN gateway URL</label>
    <input
      id="pairing-lan-gateway-url"
      class="pairing-input"
      placeholder="Set VITE_FARMSLOT_PAIRING_GATEWAY_URL"
      .value=${host.pairingLanGatewayUrl}
      @input=${(event: InputEvent) => {
        host.pairingLanUrlTouched = true;
        host.pairingLanGatewayUrl = (event.target as HTMLInputElement).value;
        invalidatePairingQr(host);
      }}
    />

    <label class="pairing-target-toggle">
      <input
        type="checkbox"
        .checked=${host.pairingIncludeRemoteGateway}
        @change=${(event: Event) => {
          host.pairingSelectionTouched = true;
          host.pairingIncludeRemoteGateway = (event.target as HTMLInputElement).checked;
          invalidatePairingQr(host);
        }}
      />
      Include remote profile
    </label>
    <label class="pairing-label" for="pairing-remote-profile-name">Remote profile name</label>
    <input
      id="pairing-remote-profile-name"
      class="pairing-input"
      .value=${host.pairingProfileName}
      @input=${(event: InputEvent) => {
        host.pairingProfileName = (event.target as HTMLInputElement).value;
        invalidatePairingQr(host);
      }}
    />

    <label class="pairing-label" for="pairing-remote-gateway-url"
      >Remote gateway URL (optional)</label
    >
    <input
      id="pairing-remote-gateway-url"
      class="pairing-input"
      placeholder="Set VITE_FARMSLOT_REMOTE_GATEWAY_URL"
      .value=${host.pairingRemoteGatewayUrl}
      @input=${(event: InputEvent) => {
        host.pairingRemoteGatewayUrl = (event.target as HTMLInputElement).value;
        invalidatePairingQr(host);
      }}
    />
  `;
}

/** The QR as a link, for a device on adb or a phone that shows this page: same code and expiry. */
function renderPairingLink(host: AppShellHost) {
  if (!host.pairingPayload) return nothing;
  const link = buildGatewayPairingLink(host.pairingPayload, host.pairingLinkScheme);
  // The link holds only URL-safe characters, so single quotes keep it whole in the device shell.
  const adbCommand = `adb shell "am start -a android.intent.action.VIEW -d '${link}'"`;
  return html`
    <div class="pairing-link">
      <select
        aria-label="Companion build"
        @change=${(event: Event) => {
          host.pairingLinkScheme = (event.target as HTMLSelectElement).value as CompanionAppScheme;
          host.pairingLinkStatus = '';
        }}
      >
        ${COMPANION_APP_SCHEMES.map(
          (scheme) =>
            html`<option value=${scheme} ?selected=${scheme === host.pairingLinkScheme}>
              ${COMPANION_BUILD_LABELS[scheme]}
            </option>`,
        )}
      </select>
      <a href=${link}>Open in Companion</a>
      <button type="button" @click=${() => void copyPairingText(host, link, 'Link copied')}>
        Copy link
      </button>
      <button
        type="button"
        @click=${() => void copyPairingText(host, adbCommand, 'adb command copied')}
      >
        Copy adb command
      </button>
      ${host.pairingLinkStatus
        ? html`<span class="pairing-link-status">${host.pairingLinkStatus}</span>`
        : nothing}
    </div>
  `;
}

function renderPairingQrSection(host: AppShellHost) {
  if (!host.pairingQrDataUrl) {
    return html`
      <div class="pairing-empty">Scan this QR from Companion Settings → Pair from QR.</div>
    `;
  }
  return html`
    <div class="pairing-qr-wrap">
      ${host.pairingPayload
        ? html`
            <img class="pairing-qr" src=${host.pairingQrDataUrl} alt="Companion pairing QR" />
            <div class="pairing-expiry">
              ${host.pairingProfileCount} profile${host.pairingProfileCount === 1 ? '' : 's'} ·
              expires ${new Date(host.pairingExpiresAt).toLocaleTimeString()}
            </div>
            ${renderPairingLink(host)}
          `
        : html`
            <div class="pairing-expiry">
              This code expired at ${new Date(host.pairingExpiresAt).toLocaleTimeString()}. Generate
              a new QR.
            </div>
          `}
    </div>
  `;
}

export function renderCompanionInstallBanner(testflightPublicUrl?: string) {
  return html`
    <div class="pairing-companion-banner" data-testid="pairing-companion-banner">
      <span>Don't have Companion on your phone yet?</span>
      <div class="pairing-companion-links">
        ${companionInstallLinks(testflightPublicUrl).map(
          (link) => html`
            <a
              href="${link.href}"
              target="_blank"
              rel="noopener noreferrer"
              data-testid="pairing-companion-${link.id}"
              >${link.label}</a
            >
          `,
        )}
      </div>
    </div>
  `;
}

export function renderPairingPanel(host: AppShellHost) {
  if (!host.pairingOpen) return '';
  return html`
    ${renderPairingPanelStyles()}
    <div class="pairing-overlay" @click=${() => closePairingPanel(host)}>
      <form
        class="pairing-card"
        @submit=${(event: Event) => void createCompanionPairing(host, event)}
        @click=${(event: Event) => event.stopPropagation()}
      >
        <div class="pairing-header">
          <div>
            <div class="pairing-title">Gateway connection</div>
            <div class="pairing-copy">
              Review the current browser connection, then generate a short-lived QR code for
              Companion. The mobile app exchanges it once for the selected gateway URL and auth
              credential under the explicit authority selected below.
            </div>
          </div>
          <button class="pairing-close" type="button" @click=${() => closePairingPanel(host)}>
            ×
          </button>
        </div>

        ${renderCompanionInstallBanner()}
        ${host.pairingError ? html`<div class="pairing-error">${host.pairingError}</div>` : ''}
        ${host.pairingListenWarning
          ? html`<div class="pairing-warning">${host.pairingListenWarning}</div>`
          : ''}
        ${host.pairingCandidateStatus
          ? html`<div class="pairing-copy">${host.pairingCandidateStatus}</div>`
          : ''}
        ${renderPairingDetectedTargets(host)} ${renderPairingStatusGrid(host)}
        ${renderPairingPrincipalAccess(host)} ${renderPairingAuthoritySection(host)}
        ${renderPairingCustomTargets(host)}

        <button
          class="pairing-submit"
          type="submit"
          ?disabled=${host.pairingBusy || host.pairingListenLoading}
        >
          ${host.pairingListenLoading
            ? 'Checking gateway bind…'
            : host.pairingBusy
              ? 'Generating…'
              : 'Generate QR'}
        </button>

        ${renderPairingQrSection(host)}
      </form>
    </div>
  `;
}
