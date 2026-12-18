import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii } from '../../../styles/theme-tokens.js';

export const nativeWorkspaceUxStyles = css`
  .ws-editor-split {
    position: relative;
    display: inline-flex;
    align-items: stretch;
    flex-shrink: 0;
  }
  .ws-editor-split .ws-editor-open {
    border-radius: ${unsafeCSS(radii.sm)} 0 0 ${unsafeCSS(radii.sm)};
    border-right: 0;
  }
  .ws-editor-split-toggle {
    border-radius: 0 ${unsafeCSS(radii.sm)} ${unsafeCSS(radii.sm)} 0;
    padding: 3px 6px;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .ws-editor-menu {
    position: absolute;
    top: calc(100% + 4px);
    right: 0;
    z-index: 30;
    min-width: 148px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 4px;
    border: 1px solid #2e2e52;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
  }
  .ws-editor-menu-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
    text-align: left;
    border-color: transparent;
    background: transparent;
    padding: 4px 8px;
  }
  .ws-editor-menu-item:hover {
    background: rgba(99, 102, 241, 0.14);
  }
  .ws-editor-menu-item.active {
    background: ${unsafeCSS(colors.accent)}22;
    color: ${unsafeCSS(colors.accent)};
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
    flex: 1 1 90px;
    min-width: 0;
    max-width: 100%;
    padding: 2px 6px;
    border: 1px solid #2a2a44;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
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
  .change-dir-row:hover {
    background: rgba(99, 102, 241, 0.1);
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

  .ws-open-tabs {
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 4px 6px 0;
    background: ${unsafeCSS(colors.bgSurface)};
    border-bottom: 1px solid #1e1e36;
    overflow-x: auto;
    flex-shrink: 0;
    min-width: 0;
  }
  .ws-open-tab {
    display: inline-flex;
    align-items: center;
    max-width: 180px;
    border: 1px solid #242442;
    border-bottom: 0;
    border-radius: ${unsafeCSS(radii.sm)} ${unsafeCSS(radii.sm)} 0 0;
    background: ${unsafeCSS(colors.bgCard)};
    flex-shrink: 0;
  }
  .ws-open-tab.active {
    background: ${unsafeCSS(colors.bgBase)};
    border-color: ${unsafeCSS(colors.accent)}66;
  }
  .ws-open-tab-btn {
    border: 0;
    background: transparent;
    padding: 3px 6px 4px 8px;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: ${unsafeCSS(colors.textMuted)};
  }
  .ws-open-tab.active .ws-open-tab-btn {
    background: transparent;
    color: ${unsafeCSS(colors.textPrimary)};
    font-weight: 600;
  }
  .ws-open-tab-close {
    border: 0;
    background: transparent;
    padding: 2px 5px 3px 2px;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 11px;
    line-height: 1;
  }
  .ws-open-tab-close:hover {
    background: transparent;
    color: ${unsafeCSS(colors.textPrimary)};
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
