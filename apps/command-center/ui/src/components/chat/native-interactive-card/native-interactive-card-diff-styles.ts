import { css, unsafeCSS } from 'lit';

import { colors, radii } from '../../../styles/theme-tokens.js';

export const nativeInteractiveCardDiffStyles = css`
  .diff-stat-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 700;
    border: 1px solid #303052;
    background: ${unsafeCSS(colors.bgCard)};
  }
  .stat-add {
    color: ${unsafeCSS(colors.statusOk)};
  }
  .stat-del {
    color: ${unsafeCSS(colors.statusFail)};
  }
  .diff-files {
    display: grid;
    gap: 6px;
  }
  .diff-file {
    border: 1px solid #2b2b4a;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgCard)};
    overflow: hidden;
  }
  .diff-file-row {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 10px;
    background: transparent;
    border: 0;
    color: ${unsafeCSS(colors.textPrimary)};
    font: inherit;
    text-align: left;
  }
  .diff-file-row--toggle {
    cursor: pointer;
  }
  .diff-file-row--toggle:hover {
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .diff-file-main {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex: 1;
  }
  .diff-status {
    flex: none;
    width: 18px;
    height: 18px;
    border-radius: 4px;
    display: inline-grid;
    place-items: center;
    font-size: 10px;
    font-weight: 700;
    background: rgba(99, 102, 241, 0.16);
    color: ${unsafeCSS(colors.accentHover)};
  }
  .diff-status--added {
    background: rgba(0, 255, 136, 0.14);
    color: ${unsafeCSS(colors.statusOk)};
  }
  .diff-status--deleted {
    background: rgba(255, 68, 102, 0.14);
    color: ${unsafeCSS(colors.statusFail)};
  }
  .diff-path {
    font-size: 12px;
    color: ${unsafeCSS(colors.textPrimary)};
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .diff-counts {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    font-weight: 600;
  }
  .diff-snippet {
    margin: 0;
    padding: 8px 10px;
    border-top: 1px solid #24243e;
    background: #0b0b14;
    font-size: 11px;
    line-height: 1.45;
    overflow-x: auto;
    white-space: pre;
  }
  .diff-line--add {
    color: ${unsafeCSS(colors.statusOk)};
    background: rgba(0, 255, 136, 0.08);
    display: block;
  }
  .diff-line--del {
    color: ${unsafeCSS(colors.statusFail)};
    background: rgba(255, 68, 102, 0.08);
    display: block;
  }
  .diff-line--hunk {
    color: ${unsafeCSS(colors.accentHover)};
    display: block;
  }
  .diff-line--ctx {
    color: ${unsafeCSS(colors.textSecondary)};
    display: block;
  }
  .claim-list {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .claim-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 9px;
    border-radius: 999px;
    font-size: 11px;
    border: 1px solid #303052;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .claim-chip--proven {
    border-color: rgba(0, 255, 136, 0.38);
    background: rgba(0, 255, 136, 0.1);
    color: ${unsafeCSS(colors.statusOk)};
  }
  .claim-chip--awaiting-review {
    border-color: rgba(245, 158, 11, 0.48);
    background: rgba(245, 158, 11, 0.12);
    color: ${unsafeCSS(colors.lifecycleBusy)};
  }
  .claim-chip--failed {
    border-color: rgba(255, 68, 102, 0.48);
    background: rgba(255, 68, 102, 0.12);
    color: ${unsafeCSS(colors.statusFail)};
  }
`;
