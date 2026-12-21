import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement } from 'lit/decorators.js';

import {
  FLEET_HEALTH_SEVERITY_LABELS,
  fleetHealthPillLabel,
  summarizeFleetHealth,
} from '@farmslot/protocol';

import { colors, fonts } from '../../styles/theme-tokens.js';
import { FleetHealthController } from '../../utils/fleet-health.js';
import { navigateHash } from '../../utils/url-state.js';

/** `Gateway + N/M Nodes` in the Fleet header, colored by the worst of them; opens the Doctor. */
@customElement('fleet-health-pill')
export class FleetHealthPill extends LitElement {
  private readonly health = new FleetHealthController(this);

  static styles = css`
    button {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 9px;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 999px;
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textPrimary)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
      white-space: nowrap;
      cursor: pointer;
    }
    button:hover,
    button:focus-visible {
      border-color: ${unsafeCSS(colors.accent)};
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: ${unsafeCSS(colors.statusUnknown)};
    }
    .healthy {
      background: ${unsafeCSS(colors.statusOk)};
    }
    .warning {
      background: ${unsafeCSS(colors.statusWarn)};
    }
    .degraded {
      background: ${unsafeCSS(colors.statusFail)};
    }
  `;

  render() {
    const { snapshot, connected } = this.health.state;
    // Nothing read yet, or an account that may not read fleet health.
    if (!snapshot) return nothing;
    const summary = summarizeFleetHealth(snapshot);
    // A lost connection leaves the last verdict unconfirmed.
    const severity = connected && summary.checked ? summary.severity : 'unknown';
    const verdict = !connected
      ? 'Not connected to the gateway'
      : severity === 'unknown'
        ? 'Checking'
        : FLEET_HEALTH_SEVERITY_LABELS[severity];
    const label = fleetHealthPillLabel(summary);
    return html`<button
      type="button"
      data-testid="fleet-health-pill"
      data-severity=${severity}
      title=${`${verdict}. Open fleet health.`}
      aria-label=${`${label}: ${verdict}. Open fleet health.`}
      @click=${() => navigateHash('#doctor')}
    >
      <span class="dot ${severity}"></span>${label}
    </button>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'fleet-health-pill': FleetHealthPill;
  }
}
