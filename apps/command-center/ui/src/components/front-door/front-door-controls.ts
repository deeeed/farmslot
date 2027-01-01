import { css, html, LitElement, nothing, type PropertyValues, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { type SlotStatus, summarizeFleetHealth } from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { colors } from '../../styles/theme-tokens.js';
import { closesAnotherLayer } from '../../utils/closing-layer.js';
import { FleetHealthController } from '../../utils/fleet-health.js';
import { shortcutHint, subscribeShortcutBindings } from '../../utils/keyboard-shortcuts-live.js';
import { requestCompanionPairing } from '../app-shell/companion-pairing-event.js';

import { fleetPillLabel, skewedNodes } from './fleet-popover-model.js';
import { frontDoorStyles } from './front-door-styles.js';
import { LeadModeController } from './lead-mode-controller.js';
import { leadEnded, type LeadSessions } from './lead-mode-model.js';

type Panel = 'fleet' | 'lead';

const PANEL_MODULES: Readonly<Record<Panel, () => Promise<unknown>>> = {
  fleet: () => import('./fleet-health-popover.js'),
  lead: () => import('./lead-mode-popover.js'),
};

/** The Fleet Health pill and the Lead Mode button of the top bar. Their panels load on first use. */
@customElement('front-door-controls')
export class FrontDoorControls extends LitElement {
  @property({ attribute: false }) slots: readonly SlotStatus[] = [];
  @property({ attribute: false }) sessions: LeadSessions = new Map();
  @state() private open?: Panel;
  @state() private error = '';
  private stopHints?: () => void;
  private readonly health = new FleetHealthController(this);
  private readonly mode = new LeadModeController(this);

  static styles = [
    frontDoorStyles,
    css`
      :host {
        position: relative;
        display: flex;
        flex: none;
        gap: 6px;
      }
      .pill {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        max-width: 260px;
        padding: 3px 9px;
        border: 1px solid ${unsafeCSS(colors.bgCardHover)};
        border-radius: 999px;
        background: transparent;
        color: ${unsafeCSS(colors.textSecondary)};
        white-space: nowrap;
      }
      .pill:hover,
      .pill[aria-expanded='true'] {
        border-color: ${unsafeCSS(colors.accent)};
        background: ${unsafeCSS(colors.bgCard)};
        color: ${unsafeCSS(colors.textPrimary)};
      }
      .pill.skew {
        border-color: ${unsafeCSS(colors.statusWarn)};
      }
      .text {
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .phone {
        flex: none;
        width: 14px;
        height: 14px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.5;
        stroke-linecap: round;
      }
      .dot.live {
        animation: pulse 2.4s ease-in-out infinite;
      }
      @keyframes pulse {
        50% {
          opacity: 0.45;
        }
      }
      @media (prefers-reduced-motion: reduce) {
        .dot.live {
          animation: none;
        }
      }
      /* Beside an open sidebar, the label would push the counts out of the bar. */
      @media (max-width: 1500px) {
        .pair-label {
          display: none;
        }
      }
      @media (max-width: 1100px) {
        .pill {
          max-width: 170px;
        }
        kbd {
          display: none;
        }
      }
      @media (max-width: 720px) {
        .pill {
          max-width: 110px;
        }
      }
    `,
  ];

  private readonly onPointerDown = (event: PointerEvent) => {
    if (this.open && !event.composedPath().includes(this)) this.open = undefined;
  };

  private readonly onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !this.open || closesAnotherLayer(event, this)) return;
    // The Escape is spent here: a drawer under the panel stays.
    event.preventDefault();
    event.stopImmediatePropagation();
    this.close();
  };

  override connectedCallback(): void {
    super.connectedCallback();
    document.addEventListener('pointerdown', this.onPointerDown);
    // Before the shell's own listener on the window.
    document.addEventListener('keydown', this.onKeyDown);
    this.stopHints = subscribeShortcutBindings(() => this.requestUpdate());
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    document.removeEventListener('pointerdown', this.onPointerDown);
    document.removeEventListener('keydown', this.onKeyDown);
    this.stopHints?.();
  }

  toggleFleet(): void {
    void this.toggle('fleet');
  }

  showLead(): void {
    if (this.open !== 'lead') void this.toggle('lead');
  }

  private async toggle(panel: Panel): Promise<void> {
    if (this.open === panel) {
      this.close();
      return;
    }
    this.error = '';
    try {
      await PANEL_MODULES[panel]();
    } catch (error) {
      this.error = `This panel did not load: ${error instanceof Error ? error.message : String(error)}`;
      return;
    }
    this.open = panel;
  }

  private close(): void {
    const panel = this.open;
    this.open = undefined;
    this.renderRoot.querySelector<HTMLElement>(`[data-panel="${panel}"]`)?.focus();
  }

  protected override updated(changed: PropertyValues): void {
    if (!changed.has('open') || !this.open) return;
    const panel = this.renderRoot.querySelector<LitElement>(
      'fleet-health-popover, lead-mode-popover',
    );
    void panel?.updateComplete.then(() =>
      panel.renderRoot.querySelector<HTMLElement>('[role="dialog"]')?.focus(),
    );
  }

  private renderFleetPill() {
    const { snapshot, connected } = this.health.state;
    const summary = snapshot && summarizeFleetHealth(snapshot);
    const skew = snapshot ? skewedNodes(snapshot).length : 0;
    const tone =
      !connected || !summary?.checked
        ? ''
        : { healthy: skew ? 'warn' : 'ok', warning: 'warn', degraded: 'fail' }[summary.severity];
    const label = fleetPillLabel(snapshot, this.slots);
    return html`<button
      type="button"
      class="pill ${skew ? 'skew' : ''}"
      data-panel="fleet"
      data-testid="fleet-pulse-pill"
      aria-haspopup="dialog"
      aria-expanded=${String(this.open === 'fleet')}
      title=${`Fleet Health (${shortcutHint('global.fleetHealth')})`}
      @click=${() => this.toggleFleet()}
    >
      <span class="dot live ${tone}"></span><span class="text">${label}</span>
      <kbd>${shortcutHint('global.fleetHealth')}</kbd>
    </button>`;
  }

  private renderLeadButton() {
    const { tag } = this.mode.view(this.sessions);
    const ended = leadEnded(this.mode.lead, this.sessions);
    return html`<button
      type="button"
      class="pill ${ended ? 'skew' : ''}"
      data-panel="lead"
      data-testid="lead-mode-button"
      data-lead-mode=${this.mode.lead.mode}
      aria-haspopup="dialog"
      aria-expanded=${String(this.open === 'lead')}
      title=${ended ? `${tag} has ended. Choose another lead.` : `Lead Mode: ${tag}`}
      @click=${() => void this.toggle('lead')}
    >
      <span class="text">${tag}</span>
    </button>`;
  }

  private renderPairButton() {
    // Only an admin may create a pairing code.
    if (!gateway.isGlobalAdmin) return nothing;
    return html`<button
      type="button"
      class="pill"
      data-testid="pair-companion-button"
      aria-label="Pair Companion"
      title="Pair Companion: show a QR code for your phone"
      @click=${requestCompanionPairing}
    >
      <svg class="phone" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M4.5 1.75h7v12.5h-7zM7.25 12h1.5"></path></svg
      ><span class="text pair-label">Pair phone</span>
    </button>`;
  }

  override render() {
    return html`${this.renderFleetPill()} ${this.renderLeadButton()} ${this.renderPairButton()}
    ${this.error ? html`<span class="error" role="alert">${this.error}</span>` : nothing}
    ${this.open === 'fleet'
      ? html`<fleet-health-popover
          .slots=${this.slots}
          @close=${() => this.close()}
        ></fleet-health-popover>`
      : nothing}
    ${this.open === 'lead'
      ? html`<lead-mode-popover
          .sessions=${this.sessions}
          @close=${() => this.close()}
        ></lead-mode-popover>`
      : nothing}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'front-door-controls': FrontDoorControls;
  }
}
