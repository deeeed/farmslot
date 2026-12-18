import { css, html, LitElement, nothing, type TemplateResult, unsafeCSS } from 'lit';
import { customElement, property } from 'lit/decorators.js';

import { colors, fonts } from '../../styles/theme-tokens.js';

/** Escape closes an open fullscreen preview; every other key (or a closed frame) is ignored. */
export function shouldExitPreviewFullscreen(open: boolean, key: string): boolean {
  return open && key === 'Escape';
}

/** The focused element, following open shadow roots (an iframe's own document stays opaque). */
export function deepActiveElement(root: DocumentOrShadowRoot): Element | null {
  const active = root.activeElement;
  return active?.shadowRoot ? (deepActiveElement(active.shadowRoot) ?? active) : active;
}

/**
 * A sandboxed preview iframe keeps keystrokes inside its own document, so while fullscreen the
 * frame takes focus back whenever the iframe grabs it; clicks and scrolling still reach the
 * preview and Escape always reaches this frame.
 */
export function shouldReclaimPreviewFocus(
  open: boolean,
  focused: Pick<Element, 'tagName'> | null,
): boolean {
  return open && focused?.tagName === 'IFRAME';
}

export interface PreviewFullscreenChangeDetail {
  fullscreen: boolean;
}

/**
 * Wraps a preview (Workspace viewer, HTML board) so it can fill the viewport in place. The slotted
 * content is never re-mounted, so iframe state, scroll position, and the session survive toggling.
 * Closed, the frame is layout-transparent (`display: contents`).
 */
@customElement('preview-fullscreen-frame')
export class PreviewFullscreenFrame extends LitElement {
  @property({ type: Boolean, reflect: true }) fullscreen = false;
  @property() label = 'Preview';

  static styles = css`
    :host {
      display: contents;
    }
    :host([fullscreen]) {
      position: fixed;
      inset: 0;
      z-index: 10000;
      display: flex;
      flex-direction: column;
      min-height: 0;
      background: ${unsafeCSS(colors.bgBase)};
    }
    :host([fullscreen]) ::slotted(*) {
      min-height: 0;
    }
    :host([fullscreen]) ::slotted(:last-child) {
      flex: 1;
    }
    .fs-bar {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 4px 8px;
      border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
      color: ${unsafeCSS(colors.textSecondary)};
      font: ${unsafeCSS(fonts.sizeXs)} ${unsafeCSS(fonts.mono)};
    }
    .fs-bar span {
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .fs-bar button {
      background: ${unsafeCSS(colors.bgCard)};
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 4px;
      color: ${unsafeCSS(colors.textPrimary)};
      cursor: pointer;
      font: inherit;
      padding: 2px 8px;
    }
  `;

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener('keydown', this.onWindowKeyDown, true);
    window.removeEventListener('blur', this.onWindowBlur);
  }

  protected override updated(changed: Map<string, unknown>): void {
    if (!changed.has('fullscreen')) return;
    if (this.fullscreen) {
      window.addEventListener('keydown', this.onWindowKeyDown, true);
      window.addEventListener('blur', this.onWindowBlur);
    } else {
      window.removeEventListener('keydown', this.onWindowKeyDown, true);
      window.removeEventListener('blur', this.onWindowBlur);
    }
    if (changed.get('fullscreen') === undefined && !this.fullscreen) return;
    this.dispatchEvent(
      new CustomEvent<PreviewFullscreenChangeDetail>('preview-fullscreen-change', {
        detail: { fullscreen: this.fullscreen },
        bubbles: true,
        composed: true,
      }),
    );
  }

  /** Capture phase so Escape exits only the preview, never the drawer, palette, or session. */
  private readonly onWindowKeyDown = (event: KeyboardEvent) => {
    if (!shouldExitPreviewFullscreen(this.fullscreen, event.key)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    this.fullscreen = false;
  };

  /** Focus moving into a child frame blurs the window; reclaim it once the move settles. */
  private readonly onWindowBlur = () => {
    setTimeout(() => {
      if (!shouldReclaimPreviewFocus(this.fullscreen, deepActiveElement(document))) return;
      this.renderRoot
        .querySelector<HTMLButtonElement>('[data-testid="preview-fullscreen-close"]')
        ?.focus({ preventScroll: true });
    }, 0);
  };

  render() {
    return html`${this.fullscreen
        ? html`<div class="fs-bar" data-testid="preview-fullscreen-bar">
            <span>${this.label}</span>
            <button
              type="button"
              data-testid="preview-fullscreen-close"
              title="Exit fullscreen (Esc)"
              @click=${() => {
                this.fullscreen = false;
              }}
            >
              Close
            </button>
          </div>`
        : nothing}<slot></slot>`;
  }
}

/** Toggles the nearest enclosing `<preview-fullscreen-frame>` of a toolbar button. */
export function togglePreviewFullscreen(trigger: EventTarget | null): void {
  if (!(trigger instanceof Element)) return;
  const frame = trigger.closest('preview-fullscreen-frame');
  if (frame instanceof PreviewFullscreenFrame) frame.fullscreen = !frame.fullscreen;
}

export function renderPreviewFullscreenButton(options: {
  testId: string;
  className?: string;
}): TemplateResult {
  return html`<button
    type="button"
    class=${options.className ?? 'ws-icon-btn'}
    data-testid=${options.testId}
    title="Fullscreen preview (Esc to exit)"
    aria-label="Toggle fullscreen preview"
    @click=${(event: Event) => togglePreviewFullscreen(event.currentTarget)}
  >
    ⛶
  </button>`;
}

declare global {
  interface HTMLElementTagNameMap {
    'preview-fullscreen-frame': PreviewFullscreenFrame;
  }
}
