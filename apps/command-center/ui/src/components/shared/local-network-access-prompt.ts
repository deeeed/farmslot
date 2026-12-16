// local-network-access-prompt.ts: the user-gesture step of the hosted Command Center's
// Local Network Access flow. Shown only while the gateway client holds its socket for the
// permission; the click runs a private-network fetch so Chrome raises its native prompt.
import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { gateway } from '../../gateway-client.js';
import { requestLocalNetworkAccess } from '../../local-network-access-check.js';
import { colors, radii, spacing } from '../../styles/theme-tokens.js';

// Short tag: it appears in cold-start templates (shell, onboarding), where every byte counts.
@customElement('lna-prompt')
export class LocalNetworkAccessPrompt extends LitElement {
  /** Button only (the shell's connection pill over a saved workspace). */
  @property({ type: Boolean }) compact = false;
  @state() private access = gateway.localNetwork.held();
  @state() private requesting = false;
  private unsubscribe: (() => void) | null = null;

  static styles = css`
    :host {
      display: block;
    }
    /* Over a saved workspace: under the shell's connection indicator, top right. */
    :host([compact]) {
      position: fixed;
      top: 40px;
      right: 16px;
      z-index: 1200;
    }
    .card {
      border: 1px solid ${unsafeCSS(colors.accent)}66;
      background: ${unsafeCSS(colors.accent)}12;
      border-radius: ${unsafeCSS(radii.md)};
      padding: ${unsafeCSS(spacing.md)};
      margin-bottom: ${unsafeCSS(spacing.md)};
      line-height: 1.5;
    }
    button {
      margin-top: ${unsafeCSS(spacing.sm)};
      border: 1px solid ${unsafeCSS(colors.accent)};
      background: ${unsafeCSS(colors.accent)}22;
      color: ${unsafeCSS(colors.accent)};
      border-radius: ${unsafeCSS(radii.md)};
      padding: 9px 12px;
      font: inherit;
      cursor: pointer;
      min-height: 44px;
    }
    button.compact {
      margin-top: 0;
      min-height: 0;
      padding: 5px 9px;
      border-color: ${unsafeCSS(colors.statusWarn)};
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.statusWarn)};
      font:
        11px/16px system-ui,
        sans-serif;
    }
    button:disabled {
      opacity: 0.55;
      cursor: wait;
    }
  `;

  connectedCallback(): void {
    super.connectedCallback();
    this.unsubscribe = gateway.onConnectionChange(() => {
      this.access = gateway.localNetwork.held();
    });
    this.access = gateway.localNetwork.held();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private async allow(): Promise<void> {
    this.requesting = true;
    try {
      const gate = gateway.localNetwork.gate; // loaded: this prompt only shows once it is
      if (gate) await requestLocalNetworkAccess(gate);
    } finally {
      this.requesting = false;
      this.access = gateway.localNetwork.held();
    }
  }

  render() {
    if (!this.access) return nothing;
    const denied = this.access === 'denied';
    if (this.compact) {
      return html`<button
        class="compact"
        title="This page needs permission to reach your gateway on the local network or tailnet."
        @click=${() => this.allow()}
        ?disabled=${this.requesting}
      >
        ${denied ? 'Local network blocked: check again' : 'Allow local network access'}
      </button>`;
    }
    return html`
      <div class="card" data-lna-state=${this.access}>
        <div>
          ${denied
            ? 'This browser blocked local network access for this site, so it cannot reach your gateway at '
            : 'Your gateway is on your local network or tailnet at '}<code>${gateway.gatewayUrl}</code>.
          ${denied
            ? 'Open site settings (icon left of the address bar), set "Local network access" to Allow, then check again.'
            : 'Allow local network access, then accept the browser prompt.'}
        </div>
        <button @click=${() => this.allow()} ?disabled=${this.requesting}>
          ${this.requesting
            ? 'Waiting for the browser…'
            : denied
              ? 'Check again'
              : 'Allow local network access'}
        </button>
      </div>
    `;
  }
}
