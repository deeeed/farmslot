import { css, html, LitElement, nothing, type TemplateResult, unsafeCSS } from 'lit';
import { customElement, property } from 'lit/decorators.js';

import { colors, fonts } from '../../styles/theme-tokens.js';

/** Escape closes an open fullscreen preview; every other key (or a closed frame) is ignored. */
export function shouldExitPreviewFullscreen(open: boolean, key: string): boolean {
  return open && key === 'Escape';
}

/**
 * The browser left element fullscreen on its own (Escape, even with focus inside a sandboxed
 * iframe, or the window's fullscreen control), so the in-page overlay should close too.
 */
export function browserExitedPreviewFullscreen(
  open: boolean,
  wasBrowserFullscreen: boolean,
  fullscreenElement: object | null,
): boolean {
  return open && wasBrowserFullscreen && fullscreenElement === null;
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
    document.removeEventListener('fullscreenchange', this.onFullscreenChange);
    if (this.isBrowserFullscreenElement()) void document.exitFullscreen();
  }

  protected override updated(changed: Map<string, unknown>): void {
    if (!changed.has('fullscreen')) return;
    if (this.fullscreen) {
      window.addEventListener('keydown', this.onWindowKeyDown, true);
      document.addEventListener('fullscreenchange', this.onFullscreenChange);
      this.enterBrowserFullscreen();
    } else {
      window.removeEventListener('keydown', this.onWindowKeyDown, true);
      document.removeEventListener('fullscreenchange', this.onFullscreenChange);
      this.browserFullscreen = false;
      if (this.isBrowserFullscreenElement()) void document.exitFullscreen();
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

  /** `document.fullscreenElement` is retargeted to the outermost shadow host; ask our own root. */
  private isBrowserFullscreenElement(): boolean {
    const root = this.getRootNode();
    return (
      (root instanceof ShadowRoot || root instanceof Document) && root.fullscreenElement === this
    );
  }

  /** Whether the browser granted element fullscreen for the current open. */
  private browserFullscreen = false;

  /**
   * Browser-managed fullscreen keeps the preview keyboard-operable (Tab/Enter into report links)
   * and still exits on Escape while a sandboxed iframe holds focus. Without it (refused, or no
   * API), the fixed overlay stays and Escape works while focus is outside the iframe.
   */
  private enterBrowserFullscreen(): void {
    if (typeof this.requestFullscreen !== 'function' || document.fullscreenElement) return;
    this.requestFullscreen().then(
      () => {
        this.browserFullscreen = true;
      },
      () => {
        // Expected when the browser denies fullscreen (no user activation, policy): the in-page
        // overlay already fills the viewport, so the preview stays usable.
        this.browserFullscreen = false;
      },
    );
  }

  private readonly onFullscreenChange = () => {
    if (
      browserExitedPreviewFullscreen(
        this.fullscreen,
        this.browserFullscreen,
        document.fullscreenElement,
      )
    ) {
      this.fullscreen = false;
    }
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

/** Toggles the `<preview-fullscreen-frame>` around a toolbar button, or the one in its shadow root. */
export function togglePreviewFullscreen(trigger: EventTarget | null): void {
  if (!(trigger instanceof Element)) return;
  const root = trigger.getRootNode();
  const frame =
    trigger.closest('preview-fullscreen-frame') ??
    (root instanceof ShadowRoot ? root.querySelector('preview-fullscreen-frame') : null);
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
