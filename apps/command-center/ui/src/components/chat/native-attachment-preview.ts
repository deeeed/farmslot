import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { formatNativeAttachmentBytes, type NativeChatAttachmentRef } from '@farmslot/protocol';

import { colors, fonts, radii, shadows, spacing } from '../../styles/theme-tokens.js';

export interface AttachmentPreviewRequest {
  attachment: NativeChatAttachmentRef;
  /** The file's object URL, which stays the caller's to revoke. */
  load: () => Promise<string>;
  /** Gets the focus back when the preview closes. */
  trigger: HTMLElement;
}

/** One file of a chat message in a modal dialog: the image at full size, or its details. */
@customElement('native-attachment-preview')
export class NativeAttachmentPreview extends LitElement {
  @property({ attribute: false }) request!: AttachmentPreviewRequest;

  @state() private url = '';
  @state() private error = '';

  static styles = css`
    dialog {
      box-sizing: border-box;
      max-width: calc(100vw - 32px);
      max-height: calc(100vh - 32px);
      min-width: min(360px, calc(100vw - 32px));
      padding: 0;
      overflow: hidden;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: ${unsafeCSS(radii.lg)};
      background: ${unsafeCSS(colors.bgSurface)};
      color: ${unsafeCSS(colors.textPrimary)};
      box-shadow: ${unsafeCSS(shadows.elevated)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
    }
    dialog[open] {
      display: flex;
      flex-direction: column;
    }
    dialog::backdrop {
      background: rgba(0, 0, 0, 0.7);
    }
    header {
      display: flex;
      align-items: center;
      gap: ${unsafeCSS(spacing.md)};
      padding: ${unsafeCSS(spacing.md)};
      border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
    }
    .name {
      flex: 1;
      min-width: 0;
    }
    h2 {
      margin: 0;
      font-size: ${unsafeCSS(fonts.sizeMd)};
      overflow-wrap: anywhere;
    }
    .meta {
      color: ${unsafeCSS(colors.textMuted)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
    }
    .body {
      display: flex;
      min-height: 0;
      padding: ${unsafeCSS(spacing.md)};
      overflow: auto;
    }
    img {
      display: block;
      max-width: 100%;
      max-height: calc(100vh - 140px);
      margin: auto;
      object-fit: contain;
    }
    p {
      margin: 0;
    }
    button,
    a {
      flex-shrink: 0;
      padding: 4px 10px;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: ${unsafeCSS(radii.md)};
      background: transparent;
      color: ${unsafeCSS(colors.textPrimary)};
      font: inherit;
      text-decoration: none;
      cursor: pointer;
    }
    button:focus-visible,
    a:focus-visible {
      outline: 2px solid ${unsafeCSS(colors.accentHover)};
    }
  `;

  protected override firstUpdated(): void {
    this.dialog.showModal();
    void this.load();
  }

  private get dialog(): HTMLDialogElement {
    return this.renderRoot.querySelector('dialog')!;
  }

  private async load(): Promise<void> {
    this.error = '';
    try {
      this.url = await this.request.load();
    } catch (error) {
      // Shown in the dialog with a retry; the file's details stay readable.
      this.error = `Preview unavailable: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  private closed(): void {
    this.remove();
    if (this.request.trigger.isConnected) this.request.trigger.focus();
  }

  private renderBody() {
    const { filename, kind } = this.request.attachment;
    if (this.error)
      return html`<p role="alert" data-testid="attachment-preview-error">
        ${this.error}
        ${this.url ? nothing : html`<button type="button" @click=${this.load}>Retry</button>`}
      </p>`;
    if (!this.url) return html`<p role="status">Loading ${filename}…</p>`;
    if (kind !== 'image')
      return html`<p data-testid="attachment-preview-details">
        No inline preview for this file type. Download it to open it.
      </p>`;
    return html`<img
      src=${this.url}
      alt=${filename}
      data-testid="attachment-preview-image"
      @error=${() => (this.error = 'This image could not be displayed.')}
    />`;
  }

  override render() {
    const { filename, mimeType, byteLength } = this.request.attachment;
    return html`<dialog
      data-testid="attachment-preview"
      aria-labelledby="attachment-preview-title"
      @close=${this.closed}
      @click=${(event: Event) => {
        if (event.target === event.currentTarget) this.dialog.close();
      }}
      @keydown=${(event: KeyboardEvent) => {
        // The browser closes the dialog; whatever is open below it must stay open.
        if (event.key === 'Escape') event.stopPropagation();
      }}
    >
      <header>
        <div class="name">
          <h2 id="attachment-preview-title" data-testid="attachment-preview-name">${filename}</h2>
          <div class="meta" data-testid="attachment-preview-meta">
            ${mimeType} · ${formatNativeAttachmentBytes(byteLength)}
          </div>
        </div>
        ${this.url
          ? html`<a href=${this.url} download=${filename} data-testid="attachment-preview-download"
              >Download</a
            >`
          : nothing}
        <button
          type="button"
          autofocus
          aria-label="Close preview"
          data-testid="attachment-preview-close"
          @click=${() => this.dialog.close()}
        >
          Close
        </button>
      </header>
      <div class="body">${this.renderBody()}</div>
    </dialog>`;
  }
}

/** Over the whole page rather than in the row, so it stays open when the message leaves the queue. */
export function openAttachmentPreview(request: AttachmentPreviewRequest): void {
  const preview = document.createElement('native-attachment-preview');
  preview.request = request;
  document.body.append(preview);
}

declare global {
  interface HTMLElementTagNameMap {
    'native-attachment-preview': NativeAttachmentPreview;
  }
}
