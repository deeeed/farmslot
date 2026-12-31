import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type { GitHubRateLimitPayload } from '@farmslot/protocol';

import './copy-view-link.js';

import type { ConnectionState } from '../../gateway-client.js';
import { gatewayProfiles } from '../../gateway-profiles.js';
import { colors, fonts, layout, spacing } from '../../styles/theme-tokens.js';
import { closesAnotherLayer } from '../../utils/closing-layer.js';

import {
  gatewayHostLabel,
  type GitHubQuotaView,
  githubQuotaView,
  type ShellActivityCounts,
} from './summary-bar-model.js';

const EMPTY_ACTIVITY: ShellActivityCounts = {
  sessionsRunning: 0,
  sessionsWaiting: 0,
  runsActive: 0,
  runsGated: 0,
  needsYou: 0,
};

@customElement('fleet-summary-bar')
export class FleetSummaryBar extends LitElement {
  @property({ attribute: false }) activity: ShellActivityCounts = EMPTY_ACTIVITY;
  @property() connection: ConnectionState = 'disconnected';
  @property({ type: Boolean }) hydrated = true;
  @property({ type: Object }) quota: GitHubRateLimitPayload | null = null;
  @property() gatewayUrl = '';
  @property() authMode: 'token' | 'password' | 'none' = 'none';
  @state() private detailsOpen = false;
  @state() private gatewaysError = '';
  /** The name the current gateway was saved under; empty where the page cannot choose one. */
  @state() private gatewayName = '';

  /** The switcher is fetched with the first opening of the popover, not on cold start. */
  private toggleDetails() {
    this.detailsOpen = !this.detailsOpen;
    if (!this.detailsOpen) return;
    this.gatewaysError = '';
    import('./gateway-switcher.js').catch((error: unknown) => {
      this.gatewaysError = `Saved gateways did not load: ${error instanceof Error ? error.message : String(error)}`;
    });
  }

  /** Also on focus: the gateway may have been renamed in another window or tab. */
  private readonly loadGatewayName = async (): Promise<void> => {
    try {
      const saved = await gatewayProfiles()?.list();
      this.gatewayName = saved?.profiles.find(({ id }) => id === saved.activeProfileId)?.name ?? '';
    } catch {
      // The pill still names the gateway by its address, and the switcher shows the error.
      this.gatewayName = '';
    }
  };

  protected override willUpdate(changed: Map<PropertyKey, unknown>): void {
    if (changed.has('gatewayUrl')) void this.loadGatewayName();
  }

  private readonly onDocumentPointerDown = (event: PointerEvent) => {
    if (this.detailsOpen && !event.composedPath().includes(this)) this.detailsOpen = false;
  };

  private readonly onDocumentKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && !closesAnotherLayer(event, this)) this.detailsOpen = false;
  };

  connectedCallback() {
    super.connectedCallback();
    document.addEventListener('pointerdown', this.onDocumentPointerDown);
    document.addEventListener('keydown', this.onDocumentKeyDown);
    window.addEventListener('focus', this.loadGatewayName);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    document.removeEventListener('pointerdown', this.onDocumentPointerDown);
    document.removeEventListener('keydown', this.onDocumentKeyDown);
    window.removeEventListener('focus', this.loadGatewayName);
  }

  static styles = css`
    :host {
      display: flex;
      align-items: center;
      height: ${unsafeCSS(layout.summaryHeight)};
      background: ${unsafeCSS(colors.bgSurface)};
      border-bottom: 1px solid ${unsafeCSS(colors.bgCard)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
      color: ${unsafeCSS(colors.textSecondary)};
      gap: ${unsafeCSS(spacing.lg)};
      flex-shrink: 0;
    }
    .pills {
      display: flex;
      align-items: center;
      gap: ${unsafeCSS(spacing.sm)};
      min-width: 0;
      overflow: hidden;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 3px 9px;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 999px;
      color: ${unsafeCSS(colors.textSecondary)};
      text-decoration: none;
      white-space: nowrap;
    }
    .pill:hover {
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .pill .count {
      color: ${unsafeCSS(colors.textPrimary)};
      font-weight: 600;
    }
    .pill-label {
      color: ${unsafeCSS(colors.textMuted)};
    }
    .pill-sub.warn {
      color: ${unsafeCSS(colors.statusWarn)};
      font-weight: 600;
    }
    .pill.alert {
      border-color: ${unsafeCSS(colors.statusFail)};
      background: ${unsafeCSS(colors.statusFail)}22;
    }
    .pill.alert .count {
      color: ${unsafeCSS(colors.statusFail)};
    }
    .conn {
      position: relative;
      min-width: 0;
      margin-left: auto;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .details {
      position: absolute;
      top: calc(100% + 6px);
      right: 0;
      z-index: 50;
      display: grid;
      gap: 6px;
      min-width: 320px;
      max-width: 520px;
      padding: 10px 12px;
      background: ${unsafeCSS(colors.bgSurface)};
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 8px;
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .details code {
      word-break: break-all;
    }
    .details .k {
      display: inline-block;
      width: 64px;
      color: ${unsafeCSS(colors.textMuted)};
    }
    .details-action {
      justify-self: start;
      font: inherit;
      color: ${unsafeCSS(colors.textPrimary)};
      background: ${unsafeCSS(colors.bgCard)};
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 6px;
      padding: 4px 10px;
      cursor: pointer;
    }
    .conn slot[name='transfers']::slotted(*) {
      min-width: 0;
      flex-shrink: 1;
    }
    .conn-button {
      min-width: 0;
      flex-shrink: 0;
      display: flex;
      align-items: center;
      gap: 6px;
      background: transparent;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 999px;
      color: ${unsafeCSS(colors.textSecondary)};
      cursor: pointer;
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
      padding: 4px 8px;
    }
    copy-view-link {
      flex-shrink: 0;
    }
    .conn-button:hover {
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .conn-button:focus-visible {
      outline: 1.5px solid ${unsafeCSS(colors.accent)};
    }
    .conn-meta {
      color: ${unsafeCSS(colors.textMuted)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      max-width: 180px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .conn-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
    }
    .conn-dot.connected {
      background: ${unsafeCSS(colors.statusOk)};
    }
    .conn-dot.connecting {
      background: ${unsafeCSS(colors.statusWarn)};
      animation: pulse 1s infinite;
    }
    .conn-dot.hydrating {
      background: ${unsafeCSS(colors.statusWarn)};
      animation: pulse 1s infinite;
    }
    .conn-dot.disconnected {
      background: ${unsafeCSS(colors.statusFail)};
    }
    @keyframes pulse {
      0%,
      100% {
        opacity: 1;
      }
      50% {
        opacity: 0.4;
      }
    }
    .quota {
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 2px 8px;
      border-radius: 4px;
      font-size: ${unsafeCSS(fonts.sizeXs)};
      cursor: default;
    }
    .quota.warn {
      color: ${unsafeCSS(colors.statusWarn)};
      background: ${unsafeCSS(colors.statusWarn)}25;
    }
    .quota.crit,
    .quota.error {
      color: ${unsafeCSS(colors.statusFail)};
      background: ${unsafeCSS(colors.statusFail)}25;
      font-weight: 600;
    }
    .quota-label {
      color: ${unsafeCSS(colors.textMuted)};
    }
    .pill-glyph {
      display: none;
    }
    /* Phone widths: the collapsed sidebar's glyphs and counts, so every pill stays tappable. */
    @media (max-width: 720px) {
      :host {
        position: relative;
        height: auto;
        min-height: ${unsafeCSS(layout.summaryHeight)};
        flex-wrap: wrap;
        gap: 4px ${unsafeCSS(spacing.sm)};
      }
      .pills {
        gap: 4px;
      }
      .pill {
        padding: 3px 6px;
      }
      .pill-glyph {
        display: inline;
      }
      .pill-word {
        display: none;
      }
      .conn-meta {
        max-width: 96px;
      }
      .conn {
        position: static;
        flex-wrap: wrap;
        justify-content: flex-end;
        gap: 4px 6px;
      }
      .details {
        left: 8px;
        right: 8px;
        min-width: 0;
        max-width: none;
      }
    }
  `;

  render() {
    const a = this.activity;
    const quota = githubQuotaView(this.quota);
    return html`
      <nav class="pills" aria-label="Activity">
        <a
          class="pill"
          href="#sessions"
          data-testid="activity-pill-sessions"
          aria-label=${`Sessions: ${a.sessionsRunning} running${a.sessionsWaiting > 0 ? `, ${a.sessionsWaiting} waiting` : ''}`}
        >
          <span class="pill-label pill-glyph">&gt;</span>
          <span class="pill-label pill-word">Sessions</span>
          <span class="count">${a.sessionsRunning}</span><span class="pill-word">running</span>
          ${a.sessionsWaiting > 0
            ? html`<span class="pill-sub warn" data-testid="activity-pill-sessions-waiting"
                >${a.sessionsWaiting}<span class="pill-word"> waiting</span></span
              >`
            : nothing}
        </a>
        <a
          class="pill"
          href="#runs"
          data-testid="activity-pill-runs"
          aria-label=${`Runs: ${a.runsActive} active${a.runsGated > 0 ? `, ${a.runsGated} blocked or gated` : ''}`}
        >
          <span class="pill-label pill-glyph">@</span>
          <span class="pill-label pill-word">Runs</span>
          <span class="count">${a.runsActive}</span><span class="pill-word">active</span>
          ${a.runsGated > 0
            ? html`<span class="pill-sub warn" data-testid="activity-pill-runs-gated"
                >${a.runsGated}<span class="pill-word"> blocked/gate</span></span
              >`
            : nothing}
        </a>
        <a
          class="pill ${a.needsYou > 0 ? 'alert' : ''}"
          href="#inbox"
          data-testid="activity-pill-needs-you"
          title="Open decision gates and chat sessions waiting on you"
          aria-label=${`Needs you: ${a.needsYou}`}
        >
          <span class="pill-label">Needs<span class="pill-word"> you</span></span>
          <span class="count">${a.needsYou}</span>
        </a>
      </nav>
      <span class="conn">
        ${quota?.warning ? this.renderQuotaChip(quota) : nothing}
        <slot name="controls"></slot>
        <slot name="ui-update"></slot>
        <slot name="transfers"></slot>
        <button
          class="conn-button"
          data-testid="connection-host-pill"
          aria-expanded=${this.detailsOpen ? 'true' : 'false'}
          aria-haspopup="dialog"
          title=${`Gateway ${this.connStateLabel()} · ${this.gatewayUrl || 'no URL'}`}
          @click=${() => this.toggleDetails()}
        >
          <span class="conn-dot ${this.connStateLabel()}"></span>
          <span class="conn-meta" data-testid="gateway-pill-name"
            >${this.gatewayName || gatewayHostLabel(this.gatewayUrl)}</span
          >
          <span aria-hidden="true">▾</span>
        </button>
        <copy-view-link compact></copy-view-link>
        ${this.detailsOpen ? this.renderDetails(quota) : nothing}
      </span>
    `;
  }

  private connStateLabel(): ConnectionState | 'hydrating' {
    if (this.connection === 'connected' && !this.hydrated) return 'hydrating';
    return this.connection;
  }

  private quotaTitle(q: GitHubQuotaView): string {
    if (q.warning === 'error') return 'GitHub quota observation reported no usable limit.';
    const reset = q.expired
      ? 'Reset time passed; waiting for the next GitHub response.'
      : `Resets at ${new Date(q.resetAt).toLocaleTimeString()}.`;
    return `Lowest remaining GitHub quota${q.buckets ? ` (${q.buckets})` : ''}: ${q.remaining}/${q.limit} ${q.resource}. ${reset}`;
  }

  private renderQuotaChip(q: GitHubQuotaView) {
    return html`<span
      class="quota ${q.warning}"
      data-testid="github-quota-warning"
      title=${this.quotaTitle(q)}
    >
      <span class="quota-label">gh ${q.resource}</span>
      ${q.warning === 'error' ? 'error' : `${q.remaining}/${q.limit}`}
    </span>`;
  }

  private renderDetails(quota: GitHubQuotaView | null) {
    const auth = this.authMode === 'none' ? 'no auth' : this.authMode;
    return html`<div class="details" role="dialog" data-testid="connection-details-popover">
      ${this.gatewaysError
        ? html`<div role="alert">${this.gatewaysError}</div>`
        : html`<gateway-switcher
            @gateways-changed=${() => void this.loadGatewayName()}
          ></gateway-switcher>`}
      <div><span class="k">Status</span>${this.connStateLabel()}</div>
      <div><span class="k">URL</span><code>${this.gatewayUrl || 'not set'}</code></div>
      <div><span class="k">Auth</span>${auth}</div>
      <div>
        <span class="k">GitHub</span>${quota
          ? html`<span title=${this.quotaTitle(quota)}
              >${quota.remaining}/${quota.limit} ${quota.resource}
              (${Math.round(quota.pctRemaining)}% left)</span
            >`
          : 'no quota observed yet'}
      </div>
      <button
        type="button"
        class="details-action"
        @click=${() => {
          this.detailsOpen = false;
          this.dispatchEvent(new CustomEvent('connection-details'));
        }}
      >
        Connection &amp; companion pairing…
      </button>
    </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'fleet-summary-bar': FleetSummaryBar;
  }
}
