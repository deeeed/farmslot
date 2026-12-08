import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

export const fileTreeStyles = css`
  .ctx-item[aria-disabled='true'] {
    opacity: 0.5;
    cursor: default;
  }
  :host {
    display: block;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    color: ${unsafeCSS(colors.textPrimary)};
    user-select: none;
    overflow-y: auto;
  }

  :host::-webkit-scrollbar {
    width: 6px;
  }
  :host::-webkit-scrollbar-thumb {
    background: ${unsafeCSS(colors.textMuted)};
    border-radius: 3px;
  }

  .row {
    display: flex;
    align-items: center;
    height: 24px;
    padding-right: ${unsafeCSS(spacing.md)};
    cursor: pointer;
    white-space: nowrap;
    border-radius: ${unsafeCSS(radii.sm)};
    transition:
      background 0.1s,
      opacity 0.1s;
  }
  .row:hover {
    background: rgba(99, 102, 241, 0.1);
  }
  .row.selected {
    background: rgba(99, 102, 241, 0.2);
  }

  .indicator {
    width: 14px;
    flex-shrink: 0;
    text-align: center;
    font-size: 10px;
    color: ${unsafeCSS(colors.textMuted)};
  }

  .entry-icon {
    flex-shrink: 0;
    margin-right: 5px;
  }
  .entry-icon.dir-icon {
    color: #818cf8;
  }

  .name {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .name.dir {
    color: ${unsafeCSS(colors.textPrimary)};
    font-weight: 500;
  }
  .name.file {
    color: ${unsafeCSS(colors.textSecondary)};
  }

  .row.git-ignored .name {
    color: ${unsafeCSS(colors.textMuted)};
    opacity: 0.6;
  }
  .row.git-ignored .indicator,
  .row.git-ignored .size {
    opacity: 0.55;
  }
  .row.git-ignored .entry-icon {
    opacity: 0.55;
    filter: saturate(0.2);
  }
  .row.git-ignored .entry-icon.dir-icon {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .row.git-ignored:hover .name,
  .row.git-ignored.selected .name {
    opacity: 0.85;
  }
  .row.git-ignored:hover .indicator,
  .row.git-ignored.selected .indicator,
  .row.git-ignored:hover .size,
  .row.git-ignored.selected .size {
    opacity: 0.78;
  }
  .row.git-ignored:hover .entry-icon,
  .row.git-ignored.selected .entry-icon {
    opacity: 0.78;
    filter: saturate(0.4);
  }

  .git-badge {
    margin-left: auto;
    padding-left: ${unsafeCSS(spacing.md)};
    font-size: 10px;
    font-weight: 700;
    flex-shrink: 0;
  }

  .size {
    padding-left: ${unsafeCSS(spacing.md)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textMuted)};
    flex-shrink: 0;
  }

  .ctx-menu {
    position: fixed;
    z-index: 1000;
    min-width: 160px;
    background: ${unsafeCSS(colors.bgCard)};
    border: 1px solid #2a2a44;
    border-radius: 6px;
    padding: 4px 0;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
  }

  .ctx-item {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 12px;
    font-size: ${unsafeCSS(fonts.sizeSm)};
    color: ${unsafeCSS(colors.textSecondary)};
    cursor: pointer;
    white-space: nowrap;
  }

  .ctx-item:hover {
    background: rgba(99, 102, 241, 0.15);
    color: ${unsafeCSS(colors.textPrimary)};
  }

  .ctx-item.danger:hover {
    background: rgba(255, 68, 68, 0.15);
    color: ${unsafeCSS(colors.statusFail)};
  }

  .ctx-sep {
    height: 1px;
    background: #2a2a44;
    margin: 4px 0;
  }

  .ctx-hint {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    margin-left: auto;
    padding-left: 16px;
  }
`;
