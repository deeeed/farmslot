import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import type { FleetSummary } from '@farmslot/protocol';

import { getState, subscribe } from '../../state.js';
import { colors, fonts } from '../../styles/theme-tokens.js';

const CAPACITY_FIELDS: readonly {
  key: 'busy' | 'ready' | 'held' | 'blocked' | 'disabled';
  color: string;
}[] = [
  { key: 'busy', color: colors.lifecycleBusy },
  { key: 'ready', color: colors.lifecycleReady },
  { key: 'held', color: colors.lifecycleHeld },
  { key: 'blocked', color: colors.statusFail },
  { key: 'disabled', color: colors.lifecycleDisabled },
];

/** `#fleet` slot capacity breakdown (moved off the global activity bar). */
@customElement('slot-capacity-strip')
export class SlotCapacityStrip extends LitElement {
  @state() private summary: FleetSummary | null = getState().fleet?.summary ?? null;
  private unsubscribe?: () => void;

  static styles = css`
    :host {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 4px 12px;
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
      color: ${unsafeCSS(colors.textSecondary)};
      white-space: nowrap;
    }
    .count {
      font-weight: 600;
    }
  `;

  connectedCallback() {
    super.connectedCallback();
    this.unsubscribe = subscribe((s) => {
      const next = s.fleet?.summary ?? null;
      if (next !== this.summary) this.summary = next;
    });
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.unsubscribe?.();
  }

  render() {
    const s = this.summary;
    if (!s) return nothing;
    return html`<span data-testid="slot-capacity-total"
        ><span class="count" style="color:${colors.textPrimary}">${s.total}</span> slots</span
      >
      ${CAPACITY_FIELDS.map(
        ({ key, color }) =>
          html`<span data-testid=${`slot-capacity-${key}`}
            ><span class="count" style="color:${color}">${s[key]}</span> ${key}</span
          >`,
      )}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'slot-capacity-strip': SlotCapacityStrip;
  }
}
