import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../../styles/theme-tokens.js';

export const splitViewWorkerStyles = css`
  .worker-panel {
    display: flex;
    flex-direction: column;
    background: ${unsafeCSS(colors.bgBase)};
    border-bottom: 1px solid #1e1e36;
    flex-shrink: 0;
  }

  .worker-panel-title {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textPrimary)};
    text-transform: uppercase;
    letter-spacing: 0.5px;
    white-space: nowrap;
  }

  .worker-list {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr));
    gap: ${unsafeCSS(spacing.sm)};
    min-width: 0;
    max-height: min(260px, 34vh);
    overflow-y: auto;
    overflow-x: hidden;
  }

  .worker-chip-actions {
    grid-column: 1 / -1;
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .worker-chip-btn.danger {
    color: ${unsafeCSS(colors.statusFail)};
  }

  .worker-chip-btn:disabled {
    opacity: 0.5;
    cursor: default;
  }

  .worker-chip {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
    min-width: 0;
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    background: ${unsafeCSS(colors.bgSurface)};
    border: 1px solid #2a2a44;
    border-radius: ${unsafeCSS(radii.md)};
    color: ${unsafeCSS(colors.textSecondary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }

  .worker-chip.live {
    border-color: ${unsafeCSS(colors.statusOk)}55;
  }

  .session-kind-badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 6px;
    border-radius: ${unsafeCSS(radii.sm)};
    border: 1px solid #2a2a44;
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.4px;
  }

  .session-kind-badge.copilot {
    border-color: ${unsafeCSS(colors.accent)}66;
    color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.accent)}14;
  }

  .session-kind-badge.native {
    border-color: ${unsafeCSS(colors.statusOk)}55;
    color: ${unsafeCSS(colors.statusOk)};
    background: ${unsafeCSS(colors.statusOk)}12;
  }

  .session-kind-badge.tmux {
    border-color: #353558;
    color: ${unsafeCSS(colors.textSecondary)};
    background: rgba(148, 163, 184, 0.08);
  }

  .session-kind-badge.icon-only {
    width: 20px;
    height: 20px;
    padding: 0;
    justify-content: center;
    flex-shrink: 0;
  }

  .worker-chip-title {
    color: ${unsafeCSS(colors.textPrimary)};
    min-width: 0;
    overflow-wrap: anywhere;
    line-height: 1.4;
  }

  .worker-chip-meta {
    color: ${unsafeCSS(colors.textMuted)};
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    grid-column: 1 / -1;
  }

  .worker-chip-btn {
    background: transparent;
    color: ${unsafeCSS(colors.textMuted)};
    border: 1px solid #2a2a44;
    border-radius: ${unsafeCSS(radii.sm)};
    cursor: pointer;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    padding: 2px 6px;
  }

  .worker-chip-btn:hover,
  .worker-chip-btn.active {
    color: ${unsafeCSS(colors.accent)};
    border-color: ${unsafeCSS(colors.accent)}66;
    background: ${unsafeCSS(colors.accent)}12;
  }

  .worker-chip-btn:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accent)};
    outline-offset: 1px;
  }

  .pane-icon-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    padding: 0;
    text-decoration: none;
    line-height: 1;
    flex-shrink: 0;
  }

  .worker-error {
    color: ${unsafeCSS(colors.statusWarn)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
`;
