import { css, html, LitElement, nothing, type TemplateResult, unsafeCSS } from 'lit';
import { customElement, property } from 'lit/decorators.js';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

export interface RenderUiUpdatePillOptions {
  nextAsset: string | null;
  dismissedAsset: string | null;
  onReload: () => void;
  onDismiss: () => void;
}

export function shouldShowUiUpdatePill(
  nextAsset: string | null | undefined,
  dismissedAsset: string | null | undefined,
): boolean {
  const normalizedNext = typeof nextAsset === 'string' ? nextAsset.trim() : '';
  if (!normalizedNext) return false;
  const normalizedDismissed = typeof dismissedAsset === 'string' ? dismissedAsset.trim() : '';
  return normalizedNext !== normalizedDismissed;
}

export function renderUiUpdatePill({
  nextAsset,
  dismissedAsset,
  onReload,
  onDismiss,
}: RenderUiUpdatePillOptions): TemplateResult | typeof nothing {
  if (!shouldShowUiUpdatePill(nextAsset, dismissedAsset)) {
    return nothing;
  }

  return html`
    <div class="ui-update-pill" data-testid="cc-ui-update-banner" role="status" aria-live="polite">
      <span class="ui-update-dot" aria-hidden="true"></span>
      <span class="ui-update-label">New UI build ready</span>
      <button
        type="button"
        class="ui-update-reload"
        data-testid="cc-ui-update-reload"
        @click=${onReload}
      >
        Reload
      </button>
      <button
        type="button"
        class="ui-update-dismiss"
        data-testid="cc-ui-update-dismiss"
        aria-label="Dismiss new UI build notification"
        title="Dismiss until next build"
        @click=${onDismiss}
      >
        ×
      </button>
    </div>
  `;
}

/**
 * Compact, high-contrast top-bar reload pill shown inside `<fleet-summary-bar>`
 * when the hosted Command Center `index.html` points to a newer Vite asset hash.
 */
@customElement('ui-update-pill')
export class UiUpdatePill extends LitElement {
  @property({ attribute: false }) nextAsset: string | null = null;
  @property({ attribute: false }) dismissedAsset: string | null = null;

  static override styles = css`
    :host {
      display: inline-flex;
      align-items: center;
      flex-shrink: 0;
      font-family: ${unsafeCSS(fonts.mono)};
    }
    .ui-update-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 24px;
      margin-right: ${unsafeCSS(spacing.md)};
      padding: 0 6px 0 8px;
      border-radius: 999px;
      background: ${unsafeCSS(colors.accent)};
      color: ${unsafeCSS(colors.bgBase)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      font-weight: 700;
      line-height: 1;
      white-space: nowrap;
    }
    .ui-update-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: ${unsafeCSS(colors.bgBase)};
      flex-shrink: 0;
    }
    .ui-update-label {
      letter-spacing: 0.01em;
    }
    .ui-update-reload {
      border: none;
      border-radius: ${unsafeCSS(radii.sm)};
      background: ${unsafeCSS(colors.bgBase)};
      color: ${unsafeCSS(colors.textPrimary)};
      cursor: pointer;
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      font-weight: 700;
      line-height: 1;
      padding: 3px 7px;
    }
    .ui-update-reload:hover {
      background: ${unsafeCSS(colors.bgCard)};
    }
    .ui-update-dismiss {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border: none;
      border-radius: 999px;
      background: transparent;
      color: ${unsafeCSS(colors.bgBase)};
      cursor: pointer;
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: 0.85rem;
      font-weight: 700;
      line-height: 1;
      padding: 0 3px;
      opacity: 0.8;
    }
    .ui-update-dismiss:hover {
      opacity: 1;
    }
  `;

  private handleReload(): void {
    this.dispatchEvent(new CustomEvent('reload', { bubbles: true, composed: true }));
  }

  private handleDismiss(): void {
    this.dispatchEvent(new CustomEvent('dismiss', { bubbles: true, composed: true }));
  }

  override render() {
    return renderUiUpdatePill({
      nextAsset: this.nextAsset,
      dismissedAsset: this.dismissedAsset,
      onReload: () => this.handleReload(),
      onDismiss: () => this.handleDismiss(),
    });
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'ui-update-pill': UiUpdatePill;
  }
}
