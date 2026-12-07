import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../../styles/theme-tokens.js';

export const splitViewWorkerStyles = css`
  .worker-panel {
    display: flex;
    flex-direction: column;
    gap: ${unsafeCSS(spacing.sm)};
    padding: ${unsafeCSS(spacing.md)} ${unsafeCSS(spacing.lg)};
    background: ${unsafeCSS(colors.bgBase)};
    border-bottom: 1px solid #1e1e36;
    flex-shrink: 0;
  }

  .worker-panel-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.md)};
  }

  .worker-panel-title {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textMuted)};
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }

  .worker-panel-hint {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }

  .worker-filter-row {
    display: flex;
    gap: 2px;
    align-items: center;
    flex-wrap: wrap;
  }

  .worker-filter-btn {
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textSecondary)};
    border: 1px solid #1e1e36;
    border-radius: ${unsafeCSS(radii.sm)};
    cursor: pointer;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
  }

  .worker-filter-btn.active {
    background: ${unsafeCSS(colors.accent)}22;
    color: ${unsafeCSS(colors.accent)};
    border-color: ${unsafeCSS(colors.accent)}66;
  }

  .worker-list {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 360px), 1fr));
    gap: ${unsafeCSS(spacing.sm)};
    min-width: 0;
    max-height: 28vh;
    overflow-y: auto;
    overflow-x: hidden;
  }
  details.worker-panel > summary {
    cursor: pointer;
    list-style: none;
  }
  .worker-search {
    flex: 1;
    min-width: 150px;
    padding: 6px 8px;
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textPrimary)};
    border: 1px solid #2a2a44;
    border-radius: 4px;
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
  .worker-empty {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 12px;
    padding: 8px;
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

  .worker-chip.needs-attention {
    border-color: ${unsafeCSS(colors.statusWarn)}aa;
    box-shadow: 0 0 0 1px ${unsafeCSS(colors.statusWarn)}22;
  }

  .worker-chip.stale {
    opacity: 0.7;
  }

  .worker-chip.copilot-pinned {
    border-color: ${unsafeCSS(colors.accent)}88;
    box-shadow: 0 0 0 1px ${unsafeCSS(colors.accent)}22;
  }

  .session-kind-badge {
    display: inline-flex;
    align-items: center;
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

  .worker-chip-btn.pinned {
    color: ${unsafeCSS(colors.statusWarn)};
    border-color: ${unsafeCSS(colors.statusWarn)}66;
    background: ${unsafeCSS(colors.statusWarn)}12;
  }

  .worker-error {
    color: ${unsafeCSS(colors.statusWarn)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
`;
