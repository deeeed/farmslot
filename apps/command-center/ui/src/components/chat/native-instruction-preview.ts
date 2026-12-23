import { css, html, LitElement, nothing, type PropertyValues, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { Methods, type NativeWorkspaceReadResult } from '@farmslot/protocol';

import { colors, fonts, radii, shadows, spacing } from '../../styles/theme-tokens.js';
import { copyTextToClipboard } from '../../utils/clipboard.js';
import { CopyFeedbackTimer } from '../shared/copy-feedback-model.js';
import { WorkspaceReadCancelledError, WorkspaceReads } from '../workspace/workspace-reads.js';

import { workspaceOpenError } from './native-workspace/workspace-open-error.js';
import { workspaceParams, type WorkspaceTarget } from './native-workspace/workspace-prefetch.js';

/** One instruction file of a chat, as it is in the session's folder now, in a modal dialog. */
@customElement('native-instruction-preview')
export class NativeInstructionPreview extends LitElement {
  /** The name on the chip, and the workspace file it stands for: another one for a symlink. */
  @property() file = '';
  @property() path = '';
  @property() cwd = '';
  @property() sessionId = '';
  @property() executionNodeId = '';
  @property({ attribute: false }) worker?: WorkspaceTarget['worker'];

  @state() private content?: string;
  @state() private error = '';
  @state() private copyState = '';

  private readonly reads: Pick<WorkspaceReads, 'read' | 'clear'> = new WorkspaceReads(this);
  private readonly copyFeedback = new CopyFeedbackTimer({
    copiedKey: () => this.copyState,
    setCopiedKey: (key) => (this.copyState = key),
  });

  static styles = css`
    dialog {
      box-sizing: border-box;
      width: min(860px, calc(100vw - 32px));
      max-height: min(82vh, 820px);
      padding: 0;
      overflow: hidden;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: ${unsafeCSS(radii.lg)};
      background: ${unsafeCSS(colors.bgSurface)};
      color: ${unsafeCSS(colors.textPrimary)};
      box-shadow: ${unsafeCSS(shadows.elevated)};
      font-family: ${unsafeCSS(fonts.mono)};
    }
    dialog[open] {
      display: flex;
      flex-direction: column;
    }
    dialog::backdrop {
      background: rgba(0, 0, 0, 0.62);
    }
    header {
      display: flex;
      align-items: flex-start;
      gap: ${unsafeCSS(spacing.md)};
      padding: ${unsafeCSS(spacing.lg)};
      border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
    }
    .name {
      flex: 1;
      min-width: 0;
    }
    h2 {
      margin: 0;
      font-size: ${unsafeCSS(fonts.sizeLg)};
    }
    .path {
      color: ${unsafeCSS(colors.textMuted)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      overflow-wrap: anywhere;
    }
    button {
      flex: 0 0 auto;
      padding: 4px 9px;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: ${unsafeCSS(radii.sm)};
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textSecondary)};
      font: inherit;
      font-size: ${unsafeCSS(fonts.sizeSm)};
      cursor: pointer;
    }
    button:hover:not(:disabled) {
      background: ${unsafeCSS(colors.bgCardHover)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    button:disabled {
      opacity: 0.5;
      cursor: default;
    }
    button:focus-visible,
    pre:focus-visible {
      outline: 2px solid ${unsafeCSS(colors.accent)};
      outline-offset: -2px;
    }
    pre,
    p {
      margin: 0;
      padding: ${unsafeCSS(spacing.lg)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
      line-height: 1.5;
      overflow-wrap: anywhere;
    }
    pre {
      min-height: 0;
      overflow: auto;
      font-family: inherit;
      white-space: pre-wrap;
    }
    p {
      color: ${unsafeCSS(colors.textMuted)};
    }
    p[role='alert'] {
      color: ${unsafeCSS(colors.statusFail)};
    }
  `;

  protected override willUpdate(changed: PropertyValues<this>): void {
    if (changed.has('path') || changed.has('sessionId') || changed.has('executionNodeId'))
      void this.load();
  }

  protected override firstUpdated(): void {
    this.renderRoot.querySelector('dialog')?.showModal();
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.copyFeedback.clear();
  }

  private async load(): Promise<void> {
    this.reads.clear();
    this.content = undefined;
    this.error = '';
    // The cache offers saved bytes of an earlier read first; they could hide an edit or a deletion.
    let answered = false;
    const apply = ({ content }: NativeWorkspaceReadResult) => {
      if (!answered) return;
      this.content = content;
      this.error = '';
    };
    try {
      const params = workspaceParams(this, { path: this.path });
      const read = await this.reads.read(Methods.NATIVE_SESSION_WORKSPACE_READ, params, apply, {
        current: true,
      });
      answered = true;
      apply(read);
    } catch (error) {
      // Another file or session replaced this read, or the dialog closed.
      if (error instanceof WorkspaceReadCancelledError) return;
      answered = true;
      this.error = workspaceOpenError(this.file, error);
    }
  }

  private async copy(): Promise<void> {
    try {
      await copyTextToClipboard(this.content ?? '');
      this.copyFeedback.show('Copied');
    } catch {
      // The browser refused the clipboard; the button says so and the text stays selectable.
      this.copyFeedback.show('Copy failed');
    }
  }

  private close(): void {
    this.renderRoot.querySelector('dialog')?.close();
  }

  private renderBody() {
    if (this.error) return html`<p role="alert">${this.error}</p>`;
    if (this.content === undefined) return html`<p role="status">Loading ${this.file}…</p>`;
    if (!this.content.trim()) return html`<p role="status">${this.file} is empty.</p>`;
    return html`<pre tabindex="0" data-testid="instruction-preview-content">${this.content}</pre>`;
  }

  override render() {
    return html`<dialog
      data-testid="instruction-preview"
      aria-labelledby="instruction-preview-title"
      @close=${() => this.dispatchEvent(new CustomEvent('preview-close'))}
      @click=${(event: Event) => {
        if (event.target === event.currentTarget) this.close();
      }}
      @keydown=${(event: KeyboardEvent) => {
        // The browser closes the dialog; the Co-Pilot drawer or menu below it must stay open.
        if (event.key === 'Escape') event.stopPropagation();
      }}
    >
      <header>
        <div class="name">
          <h2 id="instruction-preview-title">${this.file}</h2>
          <div class="path">
            ${this.cwd}/${this.file}${this.path === this.file ? nothing : ` → ${this.path}`}
          </div>
        </div>
        <button
          type="button"
          data-testid="instruction-preview-copy"
          ?disabled=${!this.content}
          @click=${() => this.copy()}
        >
          ${this.copyState || 'Copy'}
        </button>
        <button
          type="button"
          autofocus
          aria-label="Close preview"
          data-testid="instruction-preview-close"
          @click=${() => this.close()}
        >
          ×
        </button>
      </header>
      ${this.renderBody()}
    </dialog>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-instruction-preview': NativeInstructionPreview;
  }
}
