import { html as diff2html, parse } from 'diff2html';
import { ColorSchemeType } from 'diff2html/lib/types.js';
import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { viewChoiceField } from '@farmslot/protocol';

import 'diff2html/bundles/css/diff2html.min.css';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import { renderSanitizedHtml, type SafeHtml, sanitizeHtml } from '../../utils/safe-html.js';
import { adoptDocumentCss } from '../../utils/shadow-css.js';
import { viewBinding, ViewStateBindings } from '../../utils/view-state.js';

import {
  type DiffReviewNote,
  isEditableKeyboardEvent,
  stepDiffIndex,
} from './diff-review-nav-model.js';

type ViewMode = 'side-by-side' | 'line-by-line';

interface InlineCommentDraft {
  lineNumber: number | null;
  code: string;
  note: string;
}

@customElement('diff-review')
export class DiffReview extends LitElement {
  @property() diff = '';
  @property() filename = '';
  /** Provider edits know file creation without claiming a Git mode or rename. */
  @property({ type: Boolean }) newFile = false;
  @property({ type: Boolean }) keyboardActive = false;
  @property({ type: Boolean }) viewed = false;
  @property({ type: Boolean }) showViewedToggle = false;
  @property({ type: Number }) additions = 0;
  @property({ type: Number }) deletions = 0;
  @property({ type: Boolean }) allowComments = false;

  @state() private _viewMode: ViewMode = 'side-by-side';
  @state() private _hunkCount = 0;
  @state() private _activeHunkIndex = -1;
  @state() private _commentDraft: InlineCommentDraft | null = null;

  private _hoveredOrFocused = false;
  private readonly displayChoices = new ViewStateBindings(this, [
    viewBinding(
      viewChoiceField<ViewMode>('diffMode', 'side-by-side', ['side-by-side', 'line-by-line']),
      () => this._viewMode,
      (value) => {
        this._viewMode = value;
      },
    ),
  ]);

  private readonly _onWindowKeyDown = (event: KeyboardEvent) => {
    if (!this.keyboardActive && !this._hoveredOrFocused) return;
    if (event.defaultPrevented) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key !== 'j' && event.key !== 'k' && event.key !== 's') return;
    if (isEditableKeyboardEvent(event)) return;
    if (event.key === 'j') {
      if (this._hunkCount > 0) {
        event.preventDefault();
        this.stepHunk(1);
      }
      return;
    }
    if (event.key === 'k') {
      if (this._hunkCount > 0) {
        event.preventDefault();
        this.stepHunk(-1);
      }
      return;
    }
    if (event.key === 's') {
      event.preventDefault();
      this.toggleViewMode();
    }
  };

  private readonly _onMouseEnter = () => {
    this._hoveredOrFocused = true;
  };

  private readonly _onMouseLeave = () => {
    this._hoveredOrFocused = false;
  };

  private readonly _onFocusIn = () => {
    this._hoveredOrFocused = true;
  };

  private readonly _onFocusOut = () => {
    this._hoveredOrFocused = false;
  };

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', this._onWindowKeyDown);
    }
    this.addEventListener('mouseenter', this._onMouseEnter);
    this.addEventListener('mouseleave', this._onMouseLeave);
    this.addEventListener('focusin', this._onFocusIn);
    this.addEventListener('focusout', this._onFocusOut);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this._onWindowKeyDown);
    }
    this.removeEventListener('mouseenter', this._onMouseEnter);
    this.removeEventListener('mouseleave', this._onMouseLeave);
    this.removeEventListener('focusin', this._onFocusIn);
    this.removeEventListener('focusout', this._onFocusOut);
  }

  override willUpdate(changed: Map<string, unknown>) {
    if (changed.has('diff') || changed.has('filename')) {
      this._activeHunkIndex = -1;
      this._commentDraft = null;
    }
    if (changed.has('diff') || changed.has('newFile')) {
      this._hunkCount = this.diff
        ? parse(this.diff).reduce((count, file) => count + file.blocks.length, 0)
        : 0;
      if (this._activeHunkIndex >= this._hunkCount) {
        this._activeHunkIndex = -1;
      }
    }
  }

  override firstUpdated() {
    adoptDocumentCss(
      this,
      (href, text) => href.includes('diff2html') || text.includes('.d2h-'),
      'diff2html',
    );
    this._highlightActiveHunk(this._getHunkRowGroups(), false);
  }

  override updated(changed: Map<string, unknown>) {
    if (changed.has('diff') || changed.has('_viewMode') || changed.has('newFile')) {
      this._highlightActiveHunk(this._getHunkRowGroups(), false);
    }
  }

  private _getHunkRowGroups(): Element[][] {
    if (typeof this.querySelector !== 'function') return [];
    const body = this.querySelector('.dr-body');
    if (!body) return [];
    const tbodies = Array.from(body.querySelectorAll('.d2h-diff-tbody'));
    if (tbodies.length === 0) return [];
    const perPaneRows = tbodies.map((tbody) =>
      Array.from(tbody.querySelectorAll('tr')).filter(
        (row) => row.querySelector('.d2h-info') !== null,
      ),
    );
    const maxHunks = perPaneRows.reduce((max, rows) => Math.max(max, rows.length), 0);
    const groups: Element[][] = [];
    for (let index = 0; index < maxHunks; index += 1) {
      const group: Element[] = [];
      for (const rows of perPaneRows) {
        const row = rows[index];
        if (row) group.push(row);
      }
      if (group.length > 0) groups.push(group);
    }
    return groups;
  }

  private _highlightActiveHunk(groups: Element[][], shouldScroll: boolean) {
    if (typeof this.querySelectorAll !== 'function') return;
    for (const row of this.querySelectorAll('.dr-hunk-active')) {
      row.classList.remove('dr-hunk-active');
    }
    if (this._activeHunkIndex < 0 || this._activeHunkIndex >= groups.length) return;
    const matchingRows = groups[this._activeHunkIndex];
    for (const row of matchingRows) {
      row.classList.add('dr-hunk-active');
    }
    const primaryRow = matchingRows[0];
    if (shouldScroll && primaryRow && typeof primaryRow.scrollIntoView === 'function') {
      primaryRow.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  stepHunk(delta: number) {
    const groups = this._getHunkRowGroups();
    if (groups.length === 0) return;
    if (this._hunkCount !== groups.length) {
      this._hunkCount = groups.length;
    }
    this._activeHunkIndex = stepDiffIndex(groups.length, this._activeHunkIndex, delta);
    this._highlightActiveHunk(groups, true);
  }

  toggleViewMode() {
    this._viewMode = this._viewMode === 'side-by-side' ? 'line-by-line' : 'side-by-side';
  }

  private _toggleViewed() {
    this.dispatchEvent(
      new CustomEvent('diff-viewed-toggle', {
        bubbles: true,
        composed: true,
        detail: { filename: this.filename, viewed: !this.viewed },
      }),
    );
  }

  private _onDiffBodyClick(event: MouseEvent) {
    if (!this.allowComments) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const row = target.closest('tr');
    if (!row || row.querySelector('.d2h-info')) return;
    if (
      target.closest('.d2h-code-side-emptyplaceholder') ||
      target.closest('.d2h-emptyplaceholder')
    ) {
      return;
    }
    const codeEl = row.querySelector('.d2h-code-line-ctn');
    const code = (codeEl?.textContent ?? '').replace(/\r?\n$/, '');
    const lineNumText =
      row.querySelector('.line-num2')?.textContent?.trim() ||
      row.querySelector('.line-num1')?.textContent?.trim() ||
      row.querySelector('.d2h-code-side-linenumber')?.textContent?.trim() ||
      row.querySelector('.d2h-code-linenumber')?.textContent?.trim() ||
      '';
    const parsedNum = Number.parseInt(lineNumText, 10);
    const lineNumber = Number.isFinite(parsedNum) ? parsedNum : null;
    this._commentDraft = { lineNumber, code, note: '' };
    void this.updateComplete.then(() => {
      const input = this.querySelector<HTMLInputElement>('.dr-comment-input');
      input?.focus();
    });
  }

  private _submitComment(event?: Event) {
    event?.preventDefault();
    if (!this._commentDraft) return;
    const note = this._commentDraft.note.trim();
    if (!note) return;
    const detail: DiffReviewNote = {
      filename: this.filename || 'diff',
      lineNumber: this._commentDraft.lineNumber,
      code: this._commentDraft.code,
      note,
    };
    this.dispatchEvent(
      new CustomEvent<DiffReviewNote>('diff-line-comment', {
        bubbles: true,
        composed: true,
        detail,
      }),
    );
    this._commentDraft = null;
  }

  private _cachedDiffInput: { diff: string; newFile: boolean; viewMode: ViewMode } | null = null;
  private _cachedDiffHtml: SafeHtml | null = null;

  private _renderDiff(): SafeHtml {
    if (
      this._cachedDiffInput &&
      this._cachedDiffHtml !== null &&
      this._cachedDiffInput.diff === this.diff &&
      this._cachedDiffInput.newFile === this.newFile &&
      this._cachedDiffInput.viewMode === this._viewMode
    ) {
      return this._cachedDiffHtml;
    }
    const rawHtml = !this.diff
      ? '<div class="dr-empty">No diff to display</div>'
      : diff2html(
          this.newFile ? parse(this.diff).map((file) => ({ ...file, isNew: true })) : this.diff,
          {
            outputFormat: this._viewMode === 'side-by-side' ? 'side-by-side' : 'line-by-line',
            drawFileList: false,
            matching: 'lines',
            colorScheme: ColorSchemeType.DARK,
          },
        );
    const sanitized = sanitizeHtml(rawHtml);
    this._cachedDiffInput = {
      diff: this.diff,
      newFile: this.newFile,
      viewMode: this._viewMode,
    };
    this._cachedDiffHtml = sanitized;
    return sanitized;
  }

  override render() {
    const diffHtml = this._renderDiff();
    const showStats = this.additions > 0 || this.deletions > 0;
    const showViewed = this.showViewedToggle || this.viewed;
    const hunkLabel =
      this._hunkCount > 0
        ? `${this._activeHunkIndex >= 0 ? this._activeHunkIndex + 1 : 0}/${this._hunkCount}`
        : '';
    return html`
      <style>
        diff-review {
          display: flex;
          flex-direction: column;
          height: 100%;
          font-family: ${fonts.mono};
        }
        .dr-header {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: ${spacing.md};
          padding: ${spacing.sm} ${spacing.md};
          background: ${colors.bgCard};
          border-radius: ${radii.md} ${radii.md} 0 0;
          min-height: 34px;
          box-sizing: border-box;
          flex-shrink: 0;
          border-bottom: 1px solid #1e1e36;
        }
        .dr-filename {
          color: ${colors.textPrimary};
          font-size: ${fonts.sizeSm};
          font-weight: 600;
          flex: 1;
          min-width: 120px;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .dr-delta {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          font-size: ${fonts.sizeXs};
          font-variant-numeric: tabular-nums;
        }
        .dr-delta-add {
          color: ${colors.statusOk};
        }
        .dr-delta-del {
          color: ${colors.statusFail};
        }
        .dr-hunk-nav {
          display: inline-flex;
          align-items: center;
          gap: 2px;
          background: ${colors.bgSurface};
          border: 1px solid ${colors.borderControl};
          border-radius: ${radii.sm};
          padding: 1px 4px;
        }
        .dr-hunk-btn {
          border: 0;
          background: transparent;
          color: ${colors.textSecondary};
          font-family: ${fonts.mono};
          font-size: ${fonts.sizeXs};
          cursor: pointer;
          padding: 1px 4px;
          border-radius: 2px;
        }
        .dr-hunk-btn:hover {
          background: ${colors.bgCard};
          color: ${colors.textPrimary};
        }
        .dr-hunk-count {
          color: ${colors.textMuted};
          font-size: ${fonts.sizeXs};
          font-variant-numeric: tabular-nums;
          padding: 0 3px;
        }
        .dr-shortcut-hint {
          color: ${colors.textMuted};
          font-size: 10px;
          white-space: nowrap;
        }
        .dr-viewed-btn {
          padding: 3px 9px;
          border: 1px solid ${colors.borderControl};
          border-radius: ${radii.sm};
          background: transparent;
          color: ${colors.textSecondary};
          font-family: ${fonts.mono};
          font-size: ${fonts.sizeXs};
          font-weight: 600;
          cursor: pointer;
        }
        .dr-viewed-btn:hover {
          border-color: ${colors.accent};
          color: ${colors.textPrimary};
        }
        .dr-viewed-btn.viewed {
          background: rgba(0, 255, 136, 0.12);
          border-color: rgba(0, 255, 136, 0.45);
          color: ${colors.statusOk};
        }
        .dr-toggle {
          display: flex;
          gap: 1px;
        }
        .dr-toggle-btn {
          padding: 3px 10px;
          border: 1px solid ${colors.borderControl};
          background: transparent;
          color: ${colors.textSecondary};
          font-family: ${fonts.mono};
          font-size: ${fonts.sizeXs};
          cursor: pointer;
        }
        .dr-toggle-btn:first-child {
          border-radius: ${radii.sm} 0 0 ${radii.sm};
        }
        .dr-toggle-btn:last-child {
          border-radius: 0 ${radii.sm} ${radii.sm} 0;
        }
        .dr-toggle-btn.active {
          background: ${colors.accentDim};
          color: #fff;
          border-color: ${colors.accent};
        }
        .dr-comment-bar {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: ${spacing.sm};
          padding: 6px ${spacing.md};
          background: #141428;
          border-bottom: 1px solid ${colors.accent}55;
          flex-shrink: 0;
        }
        .dr-comment-ref {
          color: ${colors.textAccent};
          font-size: ${fonts.sizeXs};
          font-weight: 700;
          font-variant-numeric: tabular-nums;
          white-space: nowrap;
        }
        .dr-comment-preview {
          color: ${colors.textMuted};
          font-size: ${fonts.sizeXs};
          max-width: 220px;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .dr-comment-input {
          flex: 1;
          min-width: 180px;
          background: ${colors.bgSurface};
          border: 1px solid ${colors.borderControl};
          border-radius: ${radii.sm};
          color: ${colors.textPrimary};
          font-family: ${fonts.mono};
          font-size: ${fonts.sizeXs};
          padding: 4px 8px;
        }
        .dr-comment-input:focus {
          outline: none;
          border-color: ${colors.accent};
        }
        .dr-comment-submit {
          background: ${colors.accent};
          border: 0;
          border-radius: ${radii.sm};
          color: #fff;
          font-family: ${fonts.mono};
          font-size: ${fonts.sizeXs};
          font-weight: 700;
          padding: 4px 10px;
          cursor: pointer;
        }
        .dr-comment-submit:disabled {
          opacity: 0.75;
          cursor: default;
        }
        .dr-comment-cancel {
          background: transparent;
          border: 1px solid ${colors.borderControl};
          border-radius: ${radii.sm};
          color: ${colors.textMuted};
          font-family: ${fonts.mono};
          font-size: ${fonts.sizeXs};
          padding: 4px 8px;
          cursor: pointer;
        }
        .dr-body {
          flex: 1;
          overflow: auto;
          border-radius: 0 0 ${radii.md} ${radii.md};
          background: ${colors.bgSurface};
          min-width: 0;
          position: relative;
          contain: layout paint;
        }
        .dr-body.dr-commentable .d2h-diff-tbody tr:hover td:not(.d2h-info) {
          cursor: pointer;
          box-shadow: inset 0 0 0 1px rgba(129, 140, 248, 0.22);
        }
        .dr-body::-webkit-scrollbar {
          width: 6px;
          height: 6px;
        }
        .dr-body::-webkit-scrollbar-thumb {
          background: ${colors.textMuted};
          border-radius: 3px;
        }
        .dr-empty {
          padding: ${spacing.xl};
          color: ${colors.textMuted};
          text-align: center;
          font-size: ${fonts.sizeSm};
        }

        /* === diff2html dark theme — minimal overrides === */

        /* Hide diff2html's own file header (we have dr-header) */
        .d2h-file-header {
          display: none !important;
        }

        /* Container */
        .d2h-wrapper {
          font-family: ${fonts.mono} !important;
        }
        .d2h-file-wrapper {
          border: none !important;
          margin: 0 !important;
        }

        /* Dark backgrounds */
        .d2h-file-diff,
        .d2h-code-wrapper,
        .d2h-file-side-diff {
          background: ${colors.bgSurface} !important;
        }

        /* Code text */
        .d2h-code-line,
        .d2h-code-side-line,
        .d2h-code-line-ctn {
          font-family: ${fonts.mono} !important;
          font-size: 12px !important;
          color: ${colors.textPrimary} !important;
        }

        /* Line numbers */
        .d2h-code-linenumber,
        .d2h-code-side-linenumber {
          background: ${colors.bgCard} !important;
          color: ${colors.textMuted} !important;
          border-color: #1e1e36 !important;
          box-sizing: border-box !important;
          display: table-cell !important;
          min-width: 54px !important;
          overflow: visible !important;
          position: static !important;
          text-align: right !important;
          vertical-align: top !important;
          width: auto !important;
          white-space: nowrap !important;
        }
        .d2h-code-line,
        .d2h-code-side-line {
          box-sizing: border-box !important;
          padding-left: 8px !important;
          padding-right: 8px !important;
        }
        .d2h-code-line-ctn {
          white-space: pre !important;
        }
        .d2h-diff-table {
          table-layout: auto !important;
        }

        /* Deletions */
        .d2h-del {
          background: rgba(248, 81, 73, 0.1) !important;
          border-color: rgba(248, 81, 73, 0.2) !important;
        }
        .d2h-del .d2h-code-line-ctn {
          color: #ffa0a0 !important;
        }

        /* Insertions */
        .d2h-ins {
          background: rgba(63, 185, 80, 0.1) !important;
          border-color: rgba(63, 185, 80, 0.2) !important;
        }
        .d2h-ins .d2h-code-line-ctn {
          color: #7ee787 !important;
        }

        /* Word-level highlights */
        del.d2h-change {
          background: rgba(248, 81, 73, 0.3) !important;
          color: #ffd7d5 !important;
          text-decoration: none !important;
        }
        ins.d2h-change {
          background: rgba(63, 185, 80, 0.3) !important;
          color: #aff5b4 !important;
          text-decoration: none !important;
        }

        /* Chunk headers (@@ ... @@) */
        .d2h-info {
          background: ${colors.bgCard} !important;
          color: ${colors.textAccent} !important;
          border-color: #1e1e36 !important;
        }
        tr.dr-hunk-active td.d2h-info,
        tr.dr-hunk-active td {
          background: rgba(129, 140, 248, 0.2) !important;
          box-shadow: inset 3px 0 0 ${colors.accent};
        }

        /* Empty placeholders (side-by-side) */
        .d2h-code-side-emptyplaceholder,
        .d2h-emptyplaceholder {
          background: ${colors.bgBase} !important;
          border-color: #1e1e36 !important;
        }

        /* Table cell borders */
        .d2h-diff-tbody tr td {
          border-color: #1e1e36 !important;
        }
      </style>
      <div class="dr-header">
        <span class="dr-filename" title=${this.filename || 'diff'}>${this.filename || 'diff'}</span>
        ${showStats
          ? html`<span class="dr-delta">
              <span class="dr-delta-add">+${this.additions}</span>
              <span class="dr-delta-del">-${this.deletions}</span>
            </span>`
          : nothing}
        ${this._hunkCount > 0
          ? html`<div class="dr-hunk-nav" role="group" aria-label="Hunk navigation">
              <button
                class="dr-hunk-btn"
                title="Previous hunk (k)"
                aria-label="Previous hunk"
                @click=${() => this.stepHunk(-1)}
              >
                ↑
              </button>
              <span class="dr-hunk-count">${hunkLabel}</span>
              <button
                class="dr-hunk-btn"
                title="Next hunk (j)"
                aria-label="Next hunk"
                @click=${() => this.stepHunk(1)}
              >
                ↓
              </button>
            </div>`
          : nothing}
        <span class="dr-shortcut-hint">j/k hunk · s split</span>
        ${showViewed
          ? html`<button
              class="dr-viewed-btn ${this.viewed ? 'viewed' : ''}"
              aria-pressed=${this.viewed ? 'true' : 'false'}
              @click=${this._toggleViewed}
            >
              ${this.viewed ? 'Viewed ✓' : 'Mark viewed'}
            </button>`
          : nothing}
        <div class="dr-toggle">
          <button
            class="dr-toggle-btn ${this._viewMode === 'side-by-side' ? 'active' : ''}"
            @click=${() => {
              this._viewMode = 'side-by-side';
            }}
          >
            Split
          </button>
          <button
            class="dr-toggle-btn ${this._viewMode === 'line-by-line' ? 'active' : ''}"
            @click=${() => {
              this._viewMode = 'line-by-line';
            }}
          >
            Unified
          </button>
        </div>
      </div>
      ${this.allowComments && this._commentDraft
        ? html`<form class="dr-comment-bar" @submit=${this._submitComment}>
            <span class="dr-comment-ref">
              ${this.filename || 'diff'}${this._commentDraft.lineNumber !== null
                ? `:${this._commentDraft.lineNumber}`
                : ''}
            </span>
            ${this._commentDraft.code.trim()
              ? html`<span class="dr-comment-preview" title=${this._commentDraft.code}>
                  ${this._commentDraft.code.trim()}
                </span>`
              : nothing}
            <input
              class="dr-comment-input"
              type="text"
              placeholder="Add review note for this line…"
              .value=${this._commentDraft.note}
              @input=${(e: Event) => {
                if (!this._commentDraft || !(e.target instanceof HTMLInputElement)) return;
                this._commentDraft = { ...this._commentDraft, note: e.target.value };
              }}
              @keydown=${(e: KeyboardEvent) => {
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  this._commentDraft = null;
                }
              }}
            />
            <button
              class="dr-comment-submit"
              type="submit"
              ?disabled=${this._commentDraft.note.trim().length === 0}
            >
              Add note
            </button>
            <button
              class="dr-comment-cancel"
              type="button"
              @click=${() => {
                this._commentDraft = null;
              }}
            >
              Cancel
            </button>
          </form>`
        : nothing}
      <div
        class="dr-body ${this.allowComments ? 'dr-commentable' : ''}"
        @click=${this._onDiffBodyClick}
      >
        ${renderSanitizedHtml(diffHtml)}
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'diff-review': DiffReview;
  }
}
