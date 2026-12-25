import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii } from '../../../styles/theme-tokens.js';

import { workspaceExpandToggleStyles } from './workspace-chrome-controls.js';

export const nativeWorkspaceUxStyles = css`
  ${workspaceExpandToggleStyles}
  .ws-editor-split {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 2px;
    flex-shrink: 0;
  }
  .ws-editor-select {
    width: 96px;
    flex-shrink: 0;
  }

  .changes-controls {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 5px 6px;
    border-bottom: 1px solid #1e1e36;
    flex-shrink: 0;
  }
  .changes-scope-row,
  .changes-filter-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 4px;
    min-width: 0;
  }
  .changes-view-actions {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex-wrap: wrap;
  }
  .ws-base-ref-select {
    flex: 1 1 96px;
    min-width: 0;
    max-width: 100%;
  }

  .change-dir-row {
    display: flex;
    align-items: center;
    gap: 5px;
    width: 100%;
    text-align: left;
    padding: 3px 6px;
    margin-bottom: 1px;
    border: 1px solid transparent;
    border-radius: ${unsafeCSS(radii.sm)};
    background: transparent;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .change-dir-row:hover:not(:disabled) {
    border-color: transparent;
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .change-dir-chevron {
    width: 10px;
    text-align: center;
    color: ${unsafeCSS(colors.textMuted)};
    flex-shrink: 0;
  }
  .change-dir-label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 600;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .change-dir-count {
    padding: 0 5px;
    border-radius: 8px;
    background: #1f1f3a;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
    flex-shrink: 0;
  }
  .change-row.deleted .change-name {
    text-decoration: line-through;
    color: ${unsafeCSS(colors.textMuted)};
  }

  tab-bar {
    flex-shrink: 0;
  }

  .preview-breadcrumbs {
    display: flex;
    align-items: center;
    flex-wrap: nowrap;
    min-width: 72px;
    flex: 1 1 120px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }
  .ws-crumb-btn {
    border: 0;
    background: transparent;
    padding: 1px 2px;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: inherit;
    flex-shrink: 1;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .ws-crumb-btn:hover {
    background: rgba(99, 102, 241, 0.14);
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .ws-crumb-sep {
    color: ${unsafeCSS(colors.textMuted)};
    margin: 0 1px;
    flex-shrink: 0;
  }
  .ws-change-stepper {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    flex-shrink: 0;
  }
  .ws-step-pos {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textMuted)};
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
`;
