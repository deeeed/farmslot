// Read-only file and diff views on @pierre/diffs, the renderer T3 Code uses: highlighted with
// @pierre/highlights, line numbers, wrap, and a line reveal for file links. The library loads on
// first use, so pages without a native workspace never fetch it.
import type {
  File as PierreFile,
  FileDiff as PierreFileDiff,
  FileDiffMetadata,
  SelectedLineRange,
} from '@pierre/diffs';
import { css, html, LitElement, nothing, type PropertyValues, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { colors, fonts } from '../../styles/theme-tokens.js';
import { CODE_THEME } from '../../utils/code-highlight.js';

import { selectedDiffLines } from './diff-line-selection.js';
import { type DiffReviewNote, reviewNoteRef } from './diff-review-nav-model.js';

const loadDiffs = () => import('@pierre/diffs');

const viewStyles = css`
  :host {
    display: block;
    min-height: 0;
    overflow: auto;
    font-size: 12px;
  }
  .empty {
    padding: 12px;
    opacity: 0.7;
  }
`;

const commentStyles = css`
  .comment {
    position: sticky;
    bottom: 0;
    left: 0;
    display: grid;
    gap: 4px;
    padding: 6px 10px;
    border-top: 1px solid ${unsafeCSS(colors.borderControl)};
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
  }
  .comment label {
    overflow-wrap: anywhere;
    font-weight: 600;
  }
  .comment textarea {
    box-sizing: border-box;
    width: 100%;
    padding: 6px 8px;
    border: 1px solid ${unsafeCSS(colors.borderControl)};
    border-radius: 6px;
    background: ${unsafeCSS(colors.bgInput)};
    color: inherit;
    font: inherit;
    resize: vertical;
    field-sizing: content;
  }
  .comment textarea::placeholder {
    color: ${unsafeCSS(colors.textSecondary)};
    opacity: 1;
  }
  .comment-actions {
    display: flex;
    gap: 6px;
  }
  .comment button {
    padding: 4px 10px;
    border: 1px solid ${unsafeCSS(colors.borderControl)};
    border-radius: 6px;
    background: ${unsafeCSS(colors.bgControl)};
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  .comment button:hover:not(:disabled) {
    background: ${unsafeCSS(colors.bgControlHover)};
  }
  .comment button:disabled {
    border-style: dashed;
    color: ${unsafeCSS(colors.textSecondary)};
    cursor: default;
  }
  .comment :focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accentHover)};
    outline-offset: 1px;
  }
`;

/** The code text a view shows (line numbers included), for proofs and probes. */
function renderedText(host: LitElement): string {
  const container = host.renderRoot.querySelector('diffs-container');
  return container?.shadowRoot?.querySelector('pre')?.textContent ?? '';
}

/** A workspace file, highlighted, with `line` selected and scrolled into view when set. */
@customElement('pierre-file-view')
export class PierreFileView extends LitElement {
  static styles = viewStyles;
  @property() path = '';
  @property() content = '';
  /** 1-based line to reveal; 0 for none. */
  @property({ type: Number }) line = 0;
  private view?: PierreFile<undefined, undefined>;
  /** Bumped per render request, so a slow library load never draws a stale file. */
  private revision = 0;

  protected override updated(changed: PropertyValues<this>) {
    if (changed.has('path') || changed.has('content') || changed.has('line')) void this.draw();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.revision++;
    this.view?.cleanUp();
    this.view = undefined;
  }

  private async draw() {
    const revision = ++this.revision;
    const { File } = await loadDiffs();
    if (revision !== this.revision || !this.isConnected) return;
    const wrapper = this.renderRoot.querySelector<HTMLElement>('.file');
    if (!wrapper) return;
    this.view ??= new File<undefined, undefined>({
      theme: CODE_THEME,
      themeType: 'dark',
      preferredHighlighter: 'highlights',
      overflow: 'wrap',
      disableFileHeader: true,
      onPostRender: (node) => this.reveal(node),
    });
    this.view.render({
      file: { name: this.path, contents: this.content },
      containerWrapper: wrapper,
    });
    this.view.setSelectedLines(this.line > 0 ? { start: this.line, end: this.line } : null);
  }

  /** Scrolls the revealed line to the middle of the view once its row exists. */
  private reveal(node: HTMLElement) {
    if (this.line <= 0) return;
    const row = (node.shadowRoot ?? node).querySelector(`[data-line="${this.line}"]`);
    row?.scrollIntoView({ block: 'center' });
  }

  get renderedText(): string {
    return renderedText(this);
  }

  render() {
    return html`<div class="file" data-testid="pierre-file" data-line=${this.line || ''}></div>`;
  }
}

/**
 * One file's unified diff, parsed from a git patch. With `allowComments`, selected line numbers
 * take a note, sent as a `diff-line-comment` event.
 */
@customElement('pierre-diff-view')
export class PierreDiffView extends LitElement {
  static styles = [viewStyles, commentStyles];
  @property() filename = '';
  @property() diff = '';
  @property() diffStyle: 'unified' | 'split' = 'unified';
  @property({ type: Boolean }) allowComments = false;
  private view?: PierreFileDiff<undefined, undefined>;
  private fileDiff?: FileDiffMetadata;
  private revision = 0;
  @state() private unparsed = false;
  /** Holds the lines as they were selected: the diff may change while the note is written. */
  @state() private comment?: DiffReviewNote;
  /** Says so here too: a narrow page hides the message box behind this view. */
  @state() private added = false;

  protected override willUpdate(changed: PropertyValues<this>) {
    if (!changed.has('filename')) return;
    this.comment = undefined;
    this.added = false;
  }

  protected override updated(changed: PropertyValues<this>) {
    // The library keeps a selection by line number, which may now cover other lines.
    if (changed.has('diff') || changed.has('filename') || changed.has('diffStyle'))
      this.view?.setSelectedLines(null);
    if (
      changed.has('diff') ||
      changed.has('diffStyle') ||
      changed.has('filename') ||
      changed.has('allowComments')
    )
      void this.draw();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.revision++;
    this.view?.cleanUp();
    this.view = undefined;
  }

  private async draw() {
    const revision = ++this.revision;
    const { FileDiff, parsePatchFiles } = await loadDiffs();
    if (revision !== this.revision || !this.isConnected) return;
    const wrapper = this.renderRoot.querySelector<HTMLElement>('.diff');
    if (!wrapper) return;
    // No cache key prefix: the library would then treat a newer patch of the same file as unchanged.
    const fileDiff = parsePatchFiles(this.diff).flatMap((patch) => patch.files)[0];
    this.fileDiff = fileDiff;
    this.unparsed = !fileDiff;
    if (!fileDiff) {
      this.view?.cleanUp();
      this.view = undefined;
      return;
    }
    this.view ??= new FileDiff<undefined, undefined>({
      theme: CODE_THEME,
      themeType: 'dark',
      preferredHighlighter: 'highlights',
      overflow: 'wrap',
      diffStyle: this.diffStyle,
      onLineSelectionEnd: (range) => this.selectLines(range),
      // Shows the "+" beside the hovered line; its press ends as a selection does.
      onGutterUtilityClick: () => {},
    });
    this.view.setOptions({
      ...this.view.options,
      diffStyle: this.diffStyle,
      enableLineSelection: this.allowComments,
      enableGutterUtility: this.allowComments,
    });
    this.view.render({ fileDiff, containerWrapper: wrapper });
  }

  private selectLines(range: SelectedLineRange | null) {
    const lines = range && this.fileDiff && selectedDiffLines(this.fileDiff, range, this.diffStyle);
    const note = this.comment?.note ?? '';
    this.added = false;
    if (lines) this.comment = { filename: this.filename, ...lines, note };
    else if (!note.trim()) this.comment = undefined;
    void this.updateComplete.then(() =>
      this.renderRoot.querySelector('textarea')?.focus({ preventScroll: true }),
    );
  }

  private endComment() {
    this.comment = undefined;
    this.view?.setSelectedLines(null);
  }

  private submitComment(event: Event) {
    event.preventDefault();
    const note = this.comment?.note.trim();
    if (!this.comment || !note || !this.allowComments) return;
    this.dispatchEvent(
      new CustomEvent<DiffReviewNote>('diff-line-comment', {
        bubbles: true,
        composed: true,
        detail: { ...this.comment, note },
      }),
    );
    this.added = true;
    this.endComment();
  }

  private onCommentKeydown(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      this.endComment();
    } else if (event.key === 'Enter' && !event.shiftKey) this.submitComment(event);
  }

  private renderComment(comment: DiffReviewNote) {
    return html`<form class="comment" data-testid="diff-comment" @submit=${this.submitComment}>
      <label for="note">${reviewNoteRef(comment)}${comment.removed ? ' (removed)' : ''}</label>
      <textarea
        id="note"
        rows="1"
        data-testid="diff-comment-note"
        placeholder="Comment on the selected lines"
        .value=${comment.note}
        @input=${(event: Event) => {
          if (event.target instanceof HTMLTextAreaElement)
            this.comment = { ...comment, note: event.target.value };
        }}
        @keydown=${this.onCommentKeydown}
      ></textarea>
      <div class="comment-actions">
        <button
          data-testid="diff-comment-add"
          aria-label="Add to message"
          ?disabled=${!comment.note.trim() || !this.allowComments}
        >
          Add
        </button>
        <button type="button" data-testid="diff-comment-cancel" @click=${this.endComment}>
          Cancel
        </button>
      </div>
    </form>`;
  }

  get renderedText(): string {
    return renderedText(this);
  }

  render() {
    return html`<div class="diff" data-testid="pierre-diff"></div>
      ${this.unparsed
        ? html`<pre class="empty" data-testid="pierre-diff-raw">${this.diff}</pre>`
        : ''}
      ${this.comment ? this.renderComment(this.comment) : nothing}
      <div class=${this.added ? 'comment' : ''} role="status">
        ${this.added ? 'Added to message' : nothing}
      </div>`;
  }
}

declare global {
  interface HTMLElementEventMap {
    'diff-line-comment': CustomEvent<DiffReviewNote>;
  }
  interface HTMLElementTagNameMap {
    'pierre-file-view': PierreFileView;
    'pierre-diff-view': PierreDiffView;
  }
}
