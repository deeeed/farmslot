import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  buildGatewayPairingLink,
  buildGatewayPairingQrPayload,
  Methods,
  type PairingCreateResult,
  type PairingCreateSelfParams,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';

import { memberStyles } from './member-workspace-styles.js';

interface Pairing {
  image: string;
  link: string;
  expiresAt: string;
}

function reachableFromPhone(gatewayUrl: string): boolean {
  const { hostname } = new URL(gatewayUrl);
  return !['localhost', '127.0.0.1', '[::1]'].includes(hostname);
}

/** Pairs one more device of the signed-in person. The gateway takes the person from the session. */
@customElement('member-device-pairing')
export class MemberDevicePairing extends LitElement {
  @state() private pairing: Pairing | null = null;
  @state() private expired = false;
  @state() private busy = false;
  @state() private error = '';
  private expiry?: ReturnType<typeof setTimeout>;

  static styles = memberStyles;

  disconnectedCallback(): void {
    super.disconnectedCallback();
    clearTimeout(this.expiry);
    this.pairing = null;
  }

  private async pair(): Promise<void> {
    this.busy = true;
    this.error = '';
    this.expired = false;
    this.pairing = null;
    clearTimeout(this.expiry);
    try {
      const params: PairingCreateSelfParams = {
        gatewayUrl: gateway.gatewayUrl,
        profileName: 'Farmslot',
        ttlSeconds: 180,
      };
      const created = await gateway.request<PairingCreateResult>(
        Methods.PAIRING_CREATE_SELF,
        params,
      );
      const payload = buildGatewayPairingQrPayload(created, [
        { gatewayUrl: created.url, profileName: created.profileName },
      ]);
      const { default: QRCode } = await import('qrcode');
      const image = await QRCode.toDataURL(JSON.stringify(payload), { margin: 2, scale: 6 });
      if (!this.isConnected) return;
      this.pairing = {
        image,
        link: buildGatewayPairingLink(payload, 'farmslot'),
        expiresAt: created.expiresAt,
      };
      this.expiry = setTimeout(
        () => {
          this.pairing = null;
          this.expired = true;
        },
        Math.max(0, Date.parse(created.expiresAt) - Date.now()),
      );
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.busy = false;
    }
  }

  render() {
    return html`
      <h2>Pair a device</h2>
      <p class="muted">
        The device signs in as you. Scan the code from Companion under Settings, Pair from QR.
      </p>
      ${reachableFromPhone(gateway.gatewayUrl)
        ? nothing
        : html`<p class="muted">
            This page uses an address only this computer can reach. Open Command Center by its
            network address to pair a phone.
          </p>`}
      <button
        type="button"
        data-testid="member-pair-device"
        ?disabled=${this.busy}
        @click=${() => void this.pair()}
      >
        ${this.busy ? 'Creating a code…' : 'Pair a device'}
      </button>
      ${this.error ? html`<p class="error" role="alert">${this.error}</p>` : nothing}
      ${this.expired ? html`<p role="status">That code expired. Create a new one.</p>` : nothing}
      ${this.pairing
        ? html`<p>
              <img
                src=${this.pairing.image}
                alt="Pairing code for Companion"
                data-testid="member-pairing-qr"
              />
            </p>
            <p>
              <a href=${this.pairing.link} data-testid="member-pairing-link">Open in Companion</a>
              <span class="muted"
                >Expires ${new Date(this.pairing.expiresAt).toLocaleTimeString()}. Works once.</span
              >
            </p>`
        : nothing}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'member-device-pairing': MemberDevicePairing;
  }
}
