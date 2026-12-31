import { css, unsafeCSS } from 'lit';

import { colors, fonts, spacing } from '../../styles/theme-tokens.js';

// Comments inside the template ship to the browser, so the layout rules are explained here.
// `.toolbar` wraps rather than clips, so the bulk release stays reachable in a narrow pane.
// `.fleet-refresh-trigger` is one line at a stable width (border-box), so a selection count never
// rewraps the toolbar. `.fleet-release-hint` is always present at a fixed width, so the reason
// coming or going never moves anything. Toolbar notices share the leftover width on one line, so
// one coming or going never changes the toolbar's height.
export const fleetCanvasStyles = css`
  :host {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-width: 0;
    overflow: hidden;
  }
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${unsafeCSS(spacing.md)};
    padding: ${unsafeCSS(spacing.md)} ${unsafeCSS(spacing.xl)};
    flex-shrink: 0;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    color: ${unsafeCSS(colors.textSecondary)};
    border-bottom: 1px solid ${unsafeCSS(colors.bgCard)};
  }
  .toolbar input {
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textPrimary)};
    border: 1px solid ${unsafeCSS(colors.bgCard)};
    border-radius: 4px;
    padding: 3px 8px;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    outline: none;
    width: 210px;
  }
  .toolbar input:focus {
    border-color: ${unsafeCSS(colors.accent)};
  }
  .toggle-group {
    display: flex;
    gap: 1px;
  }
  .toggle-btn {
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textMuted)};
    border: 1px solid ${unsafeCSS(colors.bgCard)};
    padding: 3px 8px;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    cursor: pointer;
    border-radius: 0;
  }
  .toggle-btn:first-child {
    border-radius: 4px 0 0 4px;
  }
  .toggle-btn:last-child {
    border-radius: 0 4px 4px 0;
  }
  .toggle-btn.active {
    background: ${unsafeCSS(colors.accent)};
    color: #fff;
    border-color: ${unsafeCSS(colors.accent)};
  }
  .fleet-refresh-trigger {
    border-radius: 4px;
    white-space: nowrap;
    min-width: 43ch;
  }
  .fleet-release-hint {
    margin-left: auto;
    width: 34ch;
    min-height: 1.4em;
    line-height: 1.4;
    text-align: right;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .fleet-refresh-trigger.has-eligible {
    color: ${unsafeCSS(colors.accent)};
    border-color: ${unsafeCSS(colors.accent)}88;
  }
  .fleet-refresh-trigger.has-eligible:hover:not(:disabled) {
    background: ${unsafeCSS(colors.accent)}22;
    border-color: ${unsafeCSS(colors.accent)};
  }
  .fleet-refresh-trigger:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
  .canvas {
    flex: 1;
    min-width: 0;
    overflow-y: auto;
    padding: ${unsafeCSS(spacing.xl)};
    display: flex;
    flex-direction: column;
    gap: ${unsafeCSS(spacing.xl)};
  }
  farm-import-card {
    --farm-import-card-margin: 16px 16px 0;
  }
  .empty a {
    color: ${unsafeCSS(colors.accent)};
  }
  .empty {
    color: ${unsafeCSS(colors.textMuted)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeMd)};
    text-align: center;
    padding: ${unsafeCSS(spacing.xxxl)};
  }
  .rehydrating-banner {
    color: ${unsafeCSS(colors.statusWarn)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .toolbar > .rehydrating-banner {
    flex: 1 1 0;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .progress-read-retry {
    flex: none;
  }
  .resource-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    background: ${unsafeCSS(colors.bgSurface)};
    border: 1px solid ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textSecondary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .resource-controls button {
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textMuted)};
    border: 1px solid ${unsafeCSS(colors.bgCard)};
    border-radius: 4px;
    padding: 3px 8px;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    cursor: pointer;
  }
  .resource-controls button:hover:not(:disabled) {
    color: ${unsafeCSS(colors.accent)};
    border-color: ${unsafeCSS(colors.accent)};
  }
  .resource-controls button.danger:hover:not(:disabled) {
    color: ${unsafeCSS(colors.statusFail)};
    border-color: ${unsafeCSS(colors.statusFail)};
  }
  .resource-controls button:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
  .resource-flash-ok {
    color: ${unsafeCSS(colors.statusOk)};
  }
  .resource-flash-err {
    color: ${unsafeCSS(colors.statusFail)};
  }
  .resource-watch-note {
    flex-basis: 100%;
    color: ${unsafeCSS(colors.textMuted)};
    line-height: 1.45;
  }
`;
