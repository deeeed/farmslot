import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../../styles/theme-tokens.js';

export const splitViewLayoutStyles = css`
  :host {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-width: 0;
    overflow: hidden;
    background: ${unsafeCSS(colors.bgBase)};
  }

  .toolbar {
    position: relative;
    z-index: 10;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${unsafeCSS(spacing.md)};
    padding: ${unsafeCSS(spacing.md)} ${unsafeCSS(spacing.lg)};
    background: ${unsafeCSS(colors.bgSurface)};
    border-bottom: 1px solid #1e1e36;
    flex-shrink: 0;
  }

  .toolbar-label {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textMuted)};
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }

  .slot-select {
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textPrimary)};
    border: 1px solid #2a2a44;
    border-radius: ${unsafeCSS(radii.sm)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    outline: none;
    min-width: 160px;
  }

  .slot-select:focus {
    border-color: ${unsafeCSS(colors.accent)};
  }
  .slot-select option {
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textPrimary)};
  }

  .slot-selector-group {
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .pane-attention-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    flex-shrink: 0;
  }

  .pane-attention-dot.needs-input {
    background: ${unsafeCSS(colors.statusFail)};
    box-shadow: 0 0 0 2px ${unsafeCSS(colors.statusFail)}33;
    animation: pane-attention-pulse 2s ease-in-out infinite;
  }

  .pane-attention-dot.stalled {
    background: ${unsafeCSS(colors.statusWarn)};
  }

  .pane-attention-dot.working {
    background: ${unsafeCSS(colors.statusOk)};
  }

  .pane-attention-dot.idle {
    background: ${unsafeCSS(colors.textMuted)};
    opacity: 0.55;
  }

  .close-slot-btn {
    background: transparent;
    border: 1px solid transparent;
    color: ${unsafeCSS(colors.textMuted)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 12px;
    cursor: pointer;
    padding: 2px 6px;
    border-radius: ${unsafeCSS(radii.sm)};
    line-height: 1;
  }
  .close-slot-btn:hover {
    color: ${unsafeCSS(colors.textPrimary)};
    border-color: #3a3a5c;
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .close-slot-btn:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accent)};
    outline-offset: 1px;
  }

  .layout-btns {
    display: flex;
    gap: 2px;
    margin-left: auto;
  }

  .layout-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textSecondary)};
    border: 1px solid #1e1e36;
    border-radius: ${unsafeCSS(radii.sm)};
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    text-decoration: none;
    white-space: nowrap;
    cursor: pointer;
  }

  .layout-btn:hover {
    color: ${unsafeCSS(colors.textPrimary)};
    background: ${unsafeCSS(colors.bgCardHover)};
    border-color: ${unsafeCSS(colors.accent)}66;
  }

  .layout-btn:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accent)};
    outline-offset: 1px;
  }

  .layout-btns .layout-btn {
    border-radius: 0;
  }
  .layout-btns .layout-btn:first-child {
    border-radius: ${unsafeCSS(radii.sm)} 0 0 ${unsafeCSS(radii.sm)};
  }
  .layout-btns .layout-btn:last-child {
    border-radius: 0 ${unsafeCSS(radii.sm)} ${unsafeCSS(radii.sm)} 0;
  }

  .layout-btn.active {
    background: ${unsafeCSS(colors.accent)};
    color: #fff;
    border-color: ${unsafeCSS(colors.accent)};
  }

  .grid {
    flex: 1;
    display: grid;
    gap: ${unsafeCSS(spacing.md)};
    padding: ${unsafeCSS(spacing.md)};
    min-height: 0;
  }

  .grid.expanded {
    grid-template-columns: 1fr;
    grid-template-rows: 1fr;
  }

  terminal-view {
    min-height: 0;
  }

  .pane-slot {
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    border-radius: ${unsafeCSS(radii.md)};
  }

  .split-pane[data-pane-attention='needs-input'] {
    box-shadow:
      inset 0 2px 0 ${unsafeCSS(colors.statusFail)},
      0 0 0 1px ${unsafeCSS(colors.statusFail)}88;
  }

  .split-pane[data-pane-attention='stalled'] {
    box-shadow:
      inset 0 2px 0 ${unsafeCSS(colors.statusWarn)},
      0 0 0 1px ${unsafeCSS(colors.statusWarn)}77;
  }

  .pane-slot[hidden] {
    display: none;
  }

  .pane-slot > terminal-view,
  .pane-slot > .native-grid-pane,
  .pane-slot > .empty-slot {
    flex: 1;
    min-height: 0;
  }

  .native-grid-pane {
    container-type: inline-size;
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
    background: ${unsafeCSS(colors.bgSurface)};
    border: 1px solid #262642;
    border-radius: ${unsafeCSS(radii.md)};
  }

  .native-grid-pane[data-pane-attention='needs-input'] {
    border-color: ${unsafeCSS(colors.statusFail)}aa;
    box-shadow: inset 0 2px 0 ${unsafeCSS(colors.statusFail)};
  }

  .native-grid-pane[data-pane-attention='stalled'] {
    border-color: ${unsafeCSS(colors.statusWarn)}aa;
    box-shadow: inset 0 2px 0 ${unsafeCSS(colors.statusWarn)};
  }

  .pane-attention-badge {
    display: inline-flex;
    align-items: center;
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 10px;
    font-weight: 600;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .pane-attention-badge.needs-input {
    background: ${unsafeCSS(colors.statusFail)}22;
    color: #ff8a8a;
    border: 1px solid ${unsafeCSS(colors.statusFail)}66;
  }

  .pane-attention-badge.stalled {
    background: ${unsafeCSS(colors.statusWarn)}20;
    color: ${unsafeCSS(colors.statusWarn)};
    border: 1px solid ${unsafeCSS(colors.statusWarn)}66;
  }

  .native-pane-header {
    box-sizing: border-box;
    position: relative;
    z-index: 5;
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: nowrap;
    min-height: 32px;
    padding: 4px 8px;
    background: ${unsafeCSS(colors.bgCard)};
    border-bottom: 1px solid #262642;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    flex-shrink: 0;
  }

  .native-pane-header:hover,
  .native-pane-header:focus-within {
    z-index: 20;
  }

  .native-pane-title {
    color: ${unsafeCSS(colors.textPrimary)};
    font-weight: 600;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1 1 80px;
  }

  .native-pane-node {
    color: ${unsafeCSS(colors.textMuted)};
    flex: 0 8 auto;
    min-width: 0;
    max-width: 110px;
    overflow: visible;
    font-size: 11px;
  }

  .native-pane-node-text {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .native-pane-status {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--pane-status-color, ${unsafeCSS(colors.textMuted)});
    white-space: nowrap;
    flex-shrink: 0;
  }

  .native-pane-status-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
  }

  .native-pane-actions {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    flex-shrink: 0;
  }

  @container (max-width: 420px) {
    .native-pane-node,
    .native-pane-status-label {
      display: none;
    }
  }

  @container (max-width: 300px) {
    .native-pane-header runner-model-badge {
      display: none;
    }
  }

  @container (max-width: 260px) {
    .native-pane-header .pane-move {
      display: none;
    }
  }

  .native-grid-pane native-session-view {
    flex: 1;
    min-height: 0;
  }

  .empty-slot {
    display: flex;
    align-items: center;
    justify-content: center;
    background: ${unsafeCSS(colors.bgSurface)};
    border: 1px dashed #2a2a44;
    border-radius: ${unsafeCSS(radii.md)};
    color: ${unsafeCSS(colors.textMuted)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }

  @keyframes pane-attention-pulse {
    0%,
    100% {
      opacity: 1;
      transform: scale(1);
    }
    50% {
      opacity: 0.55;
      transform: scale(0.9);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .pane-attention-dot.needs-input {
      animation: none;
    }
  }
`;
