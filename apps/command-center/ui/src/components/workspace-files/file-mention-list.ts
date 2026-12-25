import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { type FileMention, fileMentionAt } from '@farmslot/protocol/workspace-files';

import { gateway } from '../../gateway-client.js';
import { colors, fonts } from '../../styles/theme-tokens.js';

import { FilePicker, type FileRow } from './file-picker.js';
import { fileIndexNotice, fileRowStyles, renderFileRows, stepRow } from './file-row-renderers.js';
import type { WorkspaceFiles } from './workspace-files.js';

/** What the list needs of the message box it writes in. */
type MentionField = Pick<
  HTMLTextAreaElement,
  'value' | 'selectionStart' | 'selectionEnd' | 'dispatchEvent' | 'focus'
> & { setRangeText(text: string, start: number, end: number, mode: 'end'): void };

/**
 * Files for the `@word` being typed in the composer below it. It reads the text box itself, since
 * a typed draft does not render the conversation again.
 */
@customElement('file-mention-list')
export class FileMentionList extends LitElement {
  @property({ attribute: false }) files?: WorkspaceFiles;
  @state() private rows: FileRow[] = [];
  @state() private active = 0;
  @state() private mention?: FileMention;
  private textarea?: MentionField;
  private picker?: FilePicker;
  private stopIndex?: () => void;
  /** Where the `@` the operator dismissed is; typing on does not bring its list back. */
  private dismissedAt = -1;

  static styles = [
    fileRowStyles,
    css`
      .menu {
        margin-bottom: 4px;
        overflow: hidden;
        border: 1px solid ${unsafeCSS(colors.bgCardHover)};
        border-radius: 8px;
        background: ${unsafeCSS(colors.bgSurface)};
        box-shadow: 0 6px 18px rgba(0, 0, 0, 0.35);
        font: 12px/1.5 ${unsafeCSS(fonts.mono)};
      }
      .rows {
        max-height: 220px;
      }
    `,
  ];

  /** The text or the caret of the composer changed. */
  follow(textarea: MentionField): void {
    this.textarea = textarea;
    const { value, selectionStart, selectionEnd } = textarea;
    const mention =
      this.files?.available && selectionStart === selectionEnd
        ? fileMentionAt(value, selectionStart)
        : undefined;
    if (!mention) {
      this.dismissedAt = -1;
      this.end();
      return;
    }
    if (mention.start === this.dismissedAt) return;
    this.dismissedAt = -1;
    this.mention = mention;
    if (!this.stopIndex) {
      this.picker = this.files!.picker(() => this.find(this.active));
      this.stopIndex = this.files!.index.observe(() => this.find(this.active));
    }
    this.find();
  }

  /** Whether the key moved in, chose from or closed the list. */
  handleKey(event: KeyboardEvent): boolean {
    if (!this.mention || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey)
      return false;
    if (event.key === 'Escape') {
      this.dismissedAt = this.mention.start;
      this.end();
      return true;
    }
    if (!this.rows.length) {
      // The files are on their way: sending now would send half a path.
      const { state } = this.files!.index;
      const coming = !state.data && !state.error && gateway.connectionState === 'connected';
      return coming && (event.key === 'Enter' || event.key === 'Tab');
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      this.active = stepRow(this.active, this.rows.length, event.key === 'ArrowDown' ? 1 : -1);
      return true;
    }
    if (event.key !== 'Enter' && event.key !== 'Tab') return false;
    this.choose(this.active);
    return true;
  }

  end(): void {
    this.stopIndex?.();
    this.stopIndex = undefined;
    this.picker = undefined;
    this.mention = undefined;
    this.rows = [];
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.end();
  }

  private find(active = 0): void {
    if (!this.mention || !this.picker) return;
    this.rows = this.picker.rows(this.mention.query).rows;
    this.active = Math.min(active, Math.max(0, this.rows.length - 1));
    this.requestUpdate();
  }

  private choose(index: number): void {
    const row = this.rows[index];
    const { mention, textarea } = this;
    if (!row || !mention || !textarea) return;
    this.end();
    // An `input` event follows, so the composer keeps this as typing, and undo takes it back.
    textarea.setRangeText(`@${row.path} `, mention.start, mention.end, 'end');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    textarea.focus();
  }

  protected override updated(): void {
    this.renderRoot
      .querySelector('.row[aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest' });
  }

  override render() {
    if (!this.mention || !this.files) return nothing;
    const notice = fileIndexNotice(this.files.index, gateway.connectionState === 'connected');
    // An ordinary word such as `@team` matches nothing and gets no box.
    if (!this.rows.length && !notice) return nothing;
    return html`<div class="menu" data-testid="file-mention-list">
      ${renderFileRows('mention', this.rows, this.active, (index) => this.choose(index))}
      ${notice
        ? html`<div class="status">
            <span role=${notice.error ? 'alert' : 'status'}>${notice.text}</span>
          </div>`
        : nothing}
    </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'file-mention-list': FileMentionList;
  }
}
