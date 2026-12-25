import { html } from 'lit';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

/** One text for every file opened, so a new viewer brings no style bindings of its own. */
const CSS = `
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
`;

export const diffReviewStyles = html`<style>
  ${CSS}
</style>`;
