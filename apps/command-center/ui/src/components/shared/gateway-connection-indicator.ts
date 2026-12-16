import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement } from 'lit/decorators.js';

import { GATEWAY_OFFLINE_LABEL } from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { colors } from '../../styles/theme-tokens.js';

@customElement('gateway-connection-indicator')
export class GatewayConnectionIndicator extends LitElement {
  private saved?: boolean;
  /**
   * Set by the shell (property binding `.savedWorkspace=`) while it shows a saved workspace
   * instead of onboarding. A plain setter, not a decorated reactive property: no attribute
   * parsing to get wrong, and no decorator helper in the cold-start bundle.
   */
  set savedWorkspace(saved: boolean) {
    this.saved = saved;
    this.requestUpdate();
  }
  private stop?: () => void;
  private stopConnection?: () => void;
  connectedCallback() {
    super.connectedCallback();
    this.stop = gateway.outage.subscribe(() => this.requestUpdate());
    this.stopConnection = gateway.onConnectionChange(() => this.requestUpdate());
  }
  disconnectedCallback() {
    this.stop?.();
    this.stopConnection?.();
    super.disconnectedCallback();
  }
  static styles = css`
    :host {
      position: fixed;
      top: 8px;
      right: 16px;
      z-index: 1200;
      pointer-events: none;
    }
    span {
      display: block;
      padding: 5px 9px;
      border-radius: 6px;
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.statusWarn)};
      font:
        11px/16px system-ui,
        sans-serif;
    }
  `;
  render() {
    // A saved workspace on screen while Local Network Access holds the socket: show the
    // action here (onboarding, shown otherwise, and Doctor carry the full explanation).
    const lna = this.saved ? gateway.localNetwork.held() : null;
    if (lna) {
      return html`<local-network-access-prompt compact></local-network-access-prompt>`;
    }
    return gateway.outage.isShown()
      ? html`<span
          role="status"
          aria-live="polite"
          title="Showing saved data. The gateway will reconnect automatically."
          >${GATEWAY_OFFLINE_LABEL}</span
        >`
      : nothing;
  }
}
