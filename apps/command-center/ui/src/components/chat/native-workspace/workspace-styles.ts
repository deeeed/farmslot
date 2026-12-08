import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../../styles/theme-tokens.js';

export const nativeWorkspaceStyles = css`
  :host {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    height: 100%;
    background: ${unsafeCSS(colors.bgBase)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }
  button {
    font: inherit;
    color: inherit;
    border: 1px solid #2a2a44;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgCard)};
    padding: 3px 8px;
    cursor: pointer;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    line-height: 1.4;
    transition:
      background 0.1s,
      border-color 0.1s,
      color 0.1s;
  }
  button:hover:not(:disabled) {
    background: ${unsafeCSS(colors.bgCardHover)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  button:focus-visible,
  input:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accent)};
    outline-offset: -1px;
  }
  button[aria-selected='true'],
  button[aria-pressed='true'],
  button.active {
    background: ${unsafeCSS(colors.accent)}22;
    border-color: ${unsafeCSS(colors.accent)}66;
    color: ${unsafeCSS(colors.accent)};
  }
  button:disabled {
    opacity: 0.45;
    cursor: default;
  }

  .ws-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding: 6px ${unsafeCSS(spacing.md)};
    background: ${unsafeCSS(colors.bgSurface)};
    border-bottom: 1px solid #1e1e36;
    flex-shrink: 0;
    min-width: 0;
  }
  .ws-title {
    font-weight: 600;
    font-size: ${unsafeCSS(fonts.sizeSm)};
    color: ${unsafeCSS(colors.textPrimary)};
    margin-right: 2px;
  }
  .ws-cwd {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
    max-width: 280px;
    padding: 1px 4px 1px 7px;
    border-radius: ${unsafeCSS(radii.sm)};
    border: 1px solid #262642;
    background: ${unsafeCSS(colors.bgCard)};
  }
  .ws-cwd-path {
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .ws-cwd-copy {
    flex-shrink: 0;
    padding: 1px 5px;
  }
  .ws-tablist,
  .ws-segmented {
    display: inline-flex;
    gap: 1px;
  }
  .ws-tablist button,
  .ws-segmented button {
    border-radius: 0;
    color: ${unsafeCSS(colors.textMuted)};
  }
  .ws-tablist button:first-child,
  .ws-segmented button:first-child {
    border-radius: ${unsafeCSS(radii.sm)} 0 0 ${unsafeCSS(radii.sm)};
  }
  .ws-tablist button:last-child,
  .ws-segmented button:last-child {
    border-radius: 0 ${unsafeCSS(radii.sm)} ${unsafeCSS(radii.sm)} 0;
  }
  .ws-count-badge {
    display: inline-block;
    margin-left: 4px;
    padding: 0 5px;
    border-radius: 8px;
    background: ${unsafeCSS(colors.accent)}2a;
    color: ${unsafeCSS(colors.accent)};
    font-size: 10px;
    font-weight: 600;
  }
  .ws-header-right {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 4px;
    margin-left: auto;
    flex-wrap: wrap;
    min-width: 0;
    max-width: 100%;
  }
  .ws-editor-open {
    color: ${unsafeCSS(colors.textSecondary)};
    white-space: nowrap;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .ws-icon-btn {
    padding: 3px 6px;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .ws-icon-btn.copied {
    color: #22c55e;
    border-color: #22c55e66;
  }
  .ws-scope {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    margin: 0;
    padding: 4px ${unsafeCSS(spacing.md)};
    border-bottom: 1px solid #1e1e3688;
    background: ${unsafeCSS(colors.bgSurface)};
  }

  .body {
    display: flex;
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }
  .tree-pane {
    display: flex;
    flex-direction: column;
    min-width: 140px;
    max-width: min(460px, 48%);
    flex-shrink: 0;
    background: ${unsafeCSS(colors.bgSurface)};
    border-right: 1px solid #1e1e36;
    min-height: 0;
  }
  .tree-pane.collapsed {
    display: none;
  }
  .filter-bar {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 5px 6px;
    border-bottom: 1px solid #1e1e36;
    flex-shrink: 0;
  }
  .filter-input {
    flex: 1;
    min-width: 0;
    padding: 3px 7px;
    border: 1px solid #2a2a44;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .filter-input::placeholder {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .filter-clear {
    padding: 2px 6px;
    color: ${unsafeCSS(colors.textMuted)};
  }
  .nav-scroll {
    flex: 1;
    overflow: auto;
    padding: 4px;
    min-height: 0;
  }
  .nav-scroll::-webkit-scrollbar {
    width: 6px;
  }
  .nav-scroll::-webkit-scrollbar-thumb {
    background: ${unsafeCSS(colors.textMuted)}66;
    border-radius: 3px;
  }
  .parent-dir-btn {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    text-align: left;
    margin-bottom: 4px;
    background: transparent;
    border-color: transparent;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .parent-dir-btn:hover {
    background: rgba(99, 102, 241, 0.1);
  }
  .change-row {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    text-align: left;
    padding: 4px 6px;
    margin-bottom: 1px;
    border: 1px solid transparent;
    border-radius: ${unsafeCSS(radii.sm)};
    background: transparent;
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }
  .change-row:hover {
    background: rgba(99, 102, 241, 0.1);
  }
  .change-row.selected {
    background: rgba(99, 102, 241, 0.2);
    border-color: ${unsafeCSS(colors.accent)}44;
  }
  .change-status {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 16px;
    height: 16px;
    border-radius: 3px;
    font-size: 10px;
    font-weight: 700;
    flex-shrink: 0;
  }
  .change-path {
    display: flex;
    flex-direction: column;
    min-width: 0;
    flex: 1;
  }
  .change-name {
    color: ${unsafeCSS(colors.textPrimary)};
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .change-dir {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .change-stats {
    display: inline-flex;
    gap: 4px;
    font-size: 10px;
    font-weight: 600;
    flex-shrink: 0;
  }
  .stat-add {
    color: #22c55e;
  }
  .stat-del {
    color: #ef4444;
  }

  .split-handle {
    width: 4px;
    cursor: col-resize;
    background: transparent;
    flex-shrink: 0;
    transition: background 0.15s;
  }
  .split-handle:hover,
  .split-handle:focus-visible,
  .split-handle.active {
    background: ${unsafeCSS(colors.accent)};
    outline: none;
  }
  .split-handle.collapsed {
    display: none;
  }

  .viewer {
    flex: 1;
    min-height: 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .preview-bar {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 5px ${unsafeCSS(spacing.md)};
    background: ${unsafeCSS(colors.bgSurface)};
    border-bottom: 1px solid #1e1e36;
    flex-shrink: 0;
    flex-wrap: wrap;
    min-width: 0;
  }
  .preview-path {
    min-width: 72px;
    flex: 1 1 120px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }
  .preview-dir {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .preview-name {
    color: ${unsafeCSS(colors.textPrimary)};
    font-weight: 600;
  }
  .preview-meta {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    white-space: nowrap;
  }
  .preview-external-badge {
    display: inline-flex;
    align-items: center;
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.01em;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .preview-external-badge.slot {
    background: ${unsafeCSS(colors.accent)}22;
    border: 1px solid ${unsafeCSS(colors.accent)}55;
    color: ${unsafeCSS(colors.accent)};
  }
  .preview-external-badge.external {
    background: rgba(245, 158, 11, 0.14);
    border: 1px solid rgba(245, 158, 11, 0.45);
    color: #f59e0b;
  }
  .preview-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 4px;
    flex-shrink: 0;
    max-width: 100%;
  }

  .viewer pierre-file-view,
  .viewer pierre-diff-view,
  .viewer .markdown {
    flex: 1;
    min-height: 0;
  }
  .markdown {
    overflow: auto;
    padding: 10px 14px;
    font-family: system-ui, sans-serif;
    font-size: ${unsafeCSS(fonts.sizeMd)};
    line-height: 1.5;
  }
  .markdown a {
    color: ${unsafeCSS(colors.accent)};
  }
  .markdown code {
    font-family: ${unsafeCSS(fonts.mono)};
    background: ${unsafeCSS(colors.bgSidebar)};
    padding: 1px 4px;
    border-radius: 3px;
  }
  .markdown pre {
    background: ${unsafeCSS(colors.bgSidebar)};
    padding: 8px;
    border-radius: 4px;
    overflow: auto;
  }
  .markdown pre code {
    background: none;
    padding: 0;
  }
  .markdown .cm-code-head {
    display: none;
  }
  .markdown table {
    border-collapse: collapse;
  }
  .markdown th,
  .markdown td {
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    padding: 2px 6px;
  }
  .error {
    color: ${unsafeCSS(colors.statusFail)};
    padding: 8px;
    overflow-wrap: anywhere;
  }
  .empty {
    padding: 14px;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }
  @media (max-width: 700px) {
    .tree-pane {
      min-width: 110px;
      max-width: 40%;
    }
  }
`;
