import { css, html, LitElement, nothing, type PropertyValues, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { colors, fonts, radii } from '../../styles/theme-tokens.js';
import { highlightedCodeHtml, onHighlighterReady } from '../../utils/code-highlight.js';
import {
  detectRawLanguage,
  PLAIN_LANGUAGE,
  prettifyRawContent,
  RAW_HIGHLIGHT_MAX_CHARS,
} from '../../utils/raw-content-format.js';

export interface RawContentView {
  text: string;
  /** The highlighter's escaped markup for `text`; undefined shows `text` itself. */
  highlighted?: string;
  /** The language's highlighter is still loading. */
  pending: boolean;
}

/** `text` highlighted as `language`, or plain when it is too large, plain text, or still loading. */
export function rawContentView(text: string, language: string): RawContentView {
  if (language === PLAIN_LANGUAGE || text.length > RAW_HIGHLIGHT_MAX_CHARS)
    return { text, pending: false };
  const highlighted = highlightedCodeHtml(text, language);
  return { text, highlighted, pending: highlighted === undefined };
}

export function renderRawContentView({ text, highlighted }: RawContentView) {
  return highlighted === undefined
    ? html`<pre data-testid="raw-content">${text}</pre>`
    : html`<div data-testid="raw-content" data-highlighted .innerHTML=${highlighted}></div>`;
}

/**
 * Raw text with syntax highlighting, and `Prettify` when its format has a more readable layout.
 * `content` itself never changes, so turning Prettify off shows exactly what was given.
 */
@customElement('raw-content-viewer')
export class RawContentViewer extends LitElement {
  static styles = css`
    :host {
      display: block;
      min-width: 0;
    }
    /* A host may sit in preformatted text; the template's own whitespace is not content. */
    .viewer {
      white-space: normal;
    }
    .bar {
      display: flex;
      justify-content: flex-end;
      margin-bottom: 8px;
    }
    button {
      appearance: none;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: ${unsafeCSS(radii.sm)};
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textSecondary)};
      font:
        600 12px system-ui,
        sans-serif;
      padding: 4px 10px;
      cursor: pointer;
    }
    button[aria-pressed='true'] {
      background: ${unsafeCSS(colors.accent)};
      color: #0b0e14;
    }
    pre {
      margin: 0;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: 13px;
      line-height: 1.55;
      /* The highlighter's theme sets its own background inline. */
      background: transparent !important;
    }
    pre code {
      font: inherit;
    }
    @media (max-width: 700px) {
      button {
        min-height: 44px;
      }
    }
  `;

  @property({ attribute: false }) content = '';
  /** File name or path, for its extension. */
  @property({ attribute: false }) fileName?: string;
  @property({ attribute: false }) mimeType?: string;
  /** False while a parent keeps this view mounted but hidden: nothing is parsed or highlighted. */
  @property({ attribute: false }) active = true;
  @state() private prettified = false;

  /** Worked out on first show, once for each content. */
  private format?: { language: string; pretty?: string };
  private view?: RawContentView;
  private stopHighlightListener?: () => void;

  override connectedCallback(): void {
    super.connectedCallback();
    this.stopHighlightListener ??= onHighlighterReady(() => {
      if (this.view?.pending) this.requestUpdate();
    });
    // The language may have finished loading while this was detached.
    if (this.view?.pending) this.requestUpdate();
  }

  override disconnectedCallback(): void {
    this.stopHighlightListener?.();
    this.stopHighlightListener = undefined;
    super.disconnectedCallback();
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    if (changed.has('content') || changed.has('fileName') || changed.has('mimeType')) {
      this.format = undefined;
      this.view = undefined;
      this.prettified = false;
    }
    if (!this.active) return;
    if (!this.format) {
      const language = detectRawLanguage(this);
      this.format = { language, pretty: prettifyRawContent(this.content, language) };
    }
    const { language, pretty } = this.format;
    const text = (this.prettified ? pretty : undefined) ?? this.content;
    if (!this.view || this.view.pending || this.view.text !== text)
      this.view = rawContentView(text, language);
  }

  protected override render() {
    return html`<div class="viewer">
      ${this.format?.pretty === undefined
        ? nothing
        : html`<div class="bar">
            <button
              type="button"
              data-testid="raw-prettify"
              aria-pressed=${this.prettified}
              title=${this.prettified ? 'Show the text as it is' : 'Indent for reading'}
              @click=${() => (this.prettified = !this.prettified)}
            >
              Prettify
            </button>
          </div>`}
      ${renderRawContentView(this.view ?? { text: this.content, pending: false })}
    </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'raw-content-viewer': RawContentViewer;
  }
}
