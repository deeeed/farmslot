import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, query, state } from 'lit/decorators.js';

import { gateway } from '../../gateway-client.js';
import { colors, fonts } from '../../styles/theme-tokens.js';
import { APPLE_PLATFORM } from '../../utils/keyboard-chord.js';

import { FilePicker, type FileRows } from './file-picker.js';
import { fileIndexNotice, fileRowStyles, renderFileRows, stepRow } from './file-row-renderers.js';
import type { WorkspaceFiles } from './workspace-files.js';

/** Finds a file of the open workspace by name. The input keeps the focus throughout. */
@customElement('file-quick-open')
export class FileQuickOpen extends LitElement {
  @property({ attribute: false }) files?: WorkspaceFiles;
  @state() private rows: FileRows = { rows: [], total: 0, line: 0, column: 0 };
  @state() private active = 0;
  @state() private failure = '';
  @query('dialog') private dialog!: HTMLDialogElement;
  @query('input') private input!: HTMLInputElement;
  private picker?: FilePicker;
  private stopIndex?: () => void;
  /** Focus was in the side pane, so that is the pane Enter opens in. */
  private fromBeside = false;

  static styles = [
    fileRowStyles,
    css`
      dialog {
        width: min(680px, calc(100vw - 32px));
        margin: 12vh auto auto;
        padding: 0;
        overflow: hidden;
        color: ${unsafeCSS(colors.textPrimary)};
        background: ${unsafeCSS(colors.bgSurface)};
        border: 1px solid ${unsafeCSS(colors.bgCardHover)};
        border-radius: 8px;
        box-shadow: 0 16px 48px rgba(0, 0, 0, 0.5);
        font: 13px/1.5 ${unsafeCSS(fonts.mono)};
      }
      dialog::backdrop {
        background: rgba(0, 0, 0, 0.45);
      }
      input {
        box-sizing: border-box;
        width: 100%;
        padding: 12px;
        color: inherit;
        background: transparent;
        border: 0;
        border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
        outline: none;
        font: inherit;
      }
      input:focus-visible {
        border-bottom-color: ${unsafeCSS(colors.accent)};
      }
      .rows {
        max-height: min(52vh, 480px);
        padding: 4px 0;
      }
      .status {
        display: flex;
        gap: 12px;
        border-top: 1px solid ${unsafeCSS(colors.bgCardHover)};
      }
      .keys {
        margin-left: auto;
        white-space: nowrap;
      }
    `,
  ];

  get isOpen(): boolean {
    return this.dialog.open;
  }

  /** Opens it, or selects the query when it is open already. */
  show(fromBeside: boolean): void {
    if (!this.files) return;
    if (this.dialog.open) {
      this.input.select();
      return;
    }
    // The `close` event of a dialog that was open a moment ago may not have come yet.
    this.release();
    this.fromBeside = fromBeside;
    this.failure = '';
    this.input.value = '';
    this.picker = this.files.picker(() => this.find(this.active));
    this.dialog.showModal();
    this.input.focus();
    this.find();
    // Prepares a held list while nothing waits for it, so the first key only searches.
    this.stopIndex = this.files.index.observe(() => {
      this.find(this.active);
      requestAnimationFrame(() => setTimeout(() => this.stopIndex && this.files?.index.files));
    });
  }

  close(): void {
    this.dialog?.close();
    this.release();
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.release();
  }

  private readonly closed = () => {
    if (!this.dialog.open) this.release();
  };

  private release(): void {
    this.stopIndex?.();
    this.stopIndex = undefined;
    this.picker = undefined;
  }

  private find(active = 0): void {
    if (!this.picker) return;
    this.rows = this.picker.rows(this.input.value);
    this.active = Math.min(active, Math.max(0, this.rows.rows.length - 1));
    // The list itself did not change, but its age or error may have.
    this.requestUpdate();
  }

  private readonly onInput = () => {
    this.failure = '';
    this.find();
  };

  private async open(index: number, otherPane: boolean): Promise<void> {
    const row = this.rows.rows[index];
    if (!row || !this.files) return;
    const { line, column } = this.rows;
    const picker = this.picker;
    const beside = otherPane !== this.fromBeside;
    const refusal = await this.files.refusal(row.path, beside);
    // Closed, or opened again, while the saved copy was looked up.
    if (picker !== this.picker) return;
    this.failure = refusal ?? '';
    if (refusal) return;
    this.close();
    this.files.open({ path: row.path, line, column }, beside);
  }

  private readonly onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      this.active = stepRow(this.active, this.rows.rows.length, event.key === 'ArrowDown' ? 1 : -1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (!event.repeat)
        void this.open(this.active, APPLE_PLATFORM ? event.metaKey : event.ctrlKey);
    }
  };

  protected override updated(changed: Map<PropertyKey, unknown>): void {
    if (changed.has('active') || changed.has('rows'))
      this.renderRoot
        .querySelector('.row[aria-selected="true"]')
        ?.scrollIntoView({ block: 'nearest' });
  }

  private renderStatus() {
    if (!this.files) return nothing;
    const notice = this.failure
      ? { text: this.failure, error: true }
      : fileIndexNotice(this.files.index, gateway.connectionState === 'connected');
    const { rows, total } = this.rows;
    const count =
      total > rows.length
        ? `${rows.length} of ${total.toLocaleString('en-US')} files`
        : !rows.length && this.files.index.paths.length
          ? this.input?.value.trim()
            ? 'No file matches'
            : 'Type part of a file name'
          : '';
    return html`<div class="status" data-testid="file-quick-open-status">
      ${notice
        ? html`<span role=${notice.error ? 'alert' : 'status'}>${notice.text}</span>`
        : nothing}
      <span>${count}</span>
      <span class="keys">Enter opens · ${APPLE_PLATFORM ? 'Cmd' : 'Ctrl'}+Enter other pane</span>
    </div>`;
  }

  override render() {
    return html`<dialog
      aria-label="Find a file"
      data-testid="file-quick-open"
      @close=${this.closed}
      @click=${(event: MouseEvent) => {
        if (event.target === this.dialog) this.close();
      }}
    >
      <input
        type="text"
        role="combobox"
        aria-label="File name"
        aria-expanded="true"
        aria-controls="file-rows"
        aria-activedescendant=${this.rows.rows.length ? `file-${this.active}` : nothing}
        placeholder="File name, or name:line"
        autocomplete="off"
        spellcheck="false"
        @input=${this.onInput}
        @keydown=${this.onKeyDown}
      />
      ${renderFileRows('file', this.rows.rows, this.active, (index, event) => {
        void this.open(index, APPLE_PLATFORM ? event.metaKey : event.ctrlKey);
      })}
      ${this.renderStatus()}
    </dialog>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'file-quick-open': FileQuickOpen;
  }
}
