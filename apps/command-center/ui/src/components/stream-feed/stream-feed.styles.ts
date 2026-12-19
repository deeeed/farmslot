// <stream-feed> styles

import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

export const streamFeedStyles = css`
  :host {
    display: flex;
    flex-direction: column;
    background: ${unsafeCSS(colors.bgSurface)};
    border: 1px solid #1e1e36;
    border-radius: ${unsafeCSS(radii.md)};
    overflow: hidden;
    min-height: 120px;
  }

  :host([chromeless]) {
    background: none;
    border: none;
    border-radius: 0;
    min-height: 0;
  }

  .toolbar {
    display: flex;
    align-items: center;
    gap: ${unsafeCSS(spacing.md)};
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    background: ${unsafeCSS(colors.bgCard)};
    border-bottom: 1px solid #1e1e36;
    flex-shrink: 0;
  }

  .toolbar-label {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textMuted)};
  }

  .toolbar-value {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textSecondary)};
  }

  .toolbar-spacer {
    flex: 1;
  }

  .toolbar-btn {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 10px;
    padding: 2px 8px;
    border: 1px solid #2a2a44;
    border-radius: 3px;
    background: transparent;
    color: ${unsafeCSS(colors.textSecondary)};
    cursor: pointer;
    transition: all 0.1s;
  }

  .toolbar-btn:hover {
    background: rgba(99, 102, 241, 0.12);
    color: ${unsafeCSS(colors.textPrimary)};
  }

  .toolbar-btn.active {
    background: ${unsafeCSS(colors.accent)}22;
    color: ${unsafeCSS(colors.accent)};
    border-color: ${unsafeCSS(colors.accent)}44;
  }

  .canvas-wrap {
    flex: 1;
    position: relative;
    min-height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: #000;
  }

  canvas {
    display: block;
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
  }

  /* The host stage maps pointers itself, so the picture fills it and is letterboxed. */
  :host([chromeless]) canvas {
    width: 100%;
    height: 100%;
  }

  .no-support {
    display: flex;
    align-items: center;
    justify-content: center;
    flex: 1;
    padding: ${unsafeCSS(spacing.xl)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    color: ${unsafeCSS(colors.statusWarn)};
    text-align: center;
  }

  .error-msg {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.statusFail)};
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    background: ${unsafeCSS(colors.statusFail)}0a;
    border-top: 1px solid ${unsafeCSS(colors.statusFail)}22;
  }

  .empty-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: ${unsafeCSS(spacing.md)};
    flex: 1;
    color: ${unsafeCSS(colors.textMuted)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }

  .empty-icon {
    font-size: 32px;
    opacity: 0.3;
  }

  .headless-state {
    padding: ${unsafeCSS(spacing.xl)};
    text-align: center;
    max-width: 320px;
  }

  .headless-title {
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }

  .headless-detail {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    line-height: 1.5;
  }

  .standby-play-btn {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.lg)};
    border: 1px solid ${unsafeCSS(colors.accent)}66;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.accent)}1a;
    color: ${unsafeCSS(colors.textPrimary)};
    cursor: pointer;
    transition:
      background 0.15s,
      border-color 0.15s;
  }

  .standby-play-btn:hover {
    background: ${unsafeCSS(colors.accent)}33;
    border-color: ${unsafeCSS(colors.accent)};
  }
`;
