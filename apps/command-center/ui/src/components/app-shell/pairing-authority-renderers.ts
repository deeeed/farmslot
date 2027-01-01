import { html } from 'lit';

import { invalidatePairingQr } from './pairing-controller.js';
import type { AppShellHost } from './types.js';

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

/** Who the paired device acts as: tucked away while there is only one owner to choose. */
export function renderPairingAuthoritySection(host: AppShellHost) {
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
