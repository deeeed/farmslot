import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii } from '../../../styles/theme-tokens.js';

/** Session name hierarchy, per-session tints and pane reorder affordances. */
export const splitViewArrangeStyles = css`
  .session-name {
    color: #f4f4fb;
    font-size: ${unsafeCSS(fonts.sizeMd)};
    font-weight: 700;
    letter-spacing: 0.1px;
    line-height: 1.3;
  }

  .session-identity {
    grid-column: 1 / -1;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    min-width: 0;
  }

  .session-state {
    color: ${unsafeCSS(colors.textSecondary)};
  }

  /* Tint uses outline and plain borders so attention box-shadows and borders stay visible. */
  .pane-slot[data-session-tint] {
    outline: 1px solid color-mix(in srgb, var(--session-accent) 70%, transparent);
    outline-offset: 1px;
  }

  .pane-slot[data-session-tint]
    .native-grid-pane:not([data-pane-attention='needs-input']):not(
      [data-pane-attention='stalled']
    ) {
    border-color: color-mix(in srgb, var(--session-accent) 60%, transparent);
  }

  .pane-slot[data-session-tint] .native-pane-header,
  .pane-slot[data-session-tint] .pane-arrange-bar {
    background: color-mix(in srgb, var(--session-accent) 16%, ${unsafeCSS(colors.bgCard)});
    border-bottom-color: color-mix(in srgb, var(--session-accent) 55%, transparent);
  }

  .pane-slot[data-pane-drag='target'] {
    outline: 2px dashed ${unsafeCSS(colors.accent)};
    outline-offset: -2px;
  }

  .pane-slot[data-pane-drag='source'] {
    opacity: 0.55;
  }

  .pane-arrange-bar {
    position: relative;
    z-index: 5;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 3px 8px;
    background: ${unsafeCSS(colors.bgCard)};
    border: 1px solid #262642;
    border-bottom: 0;
    border-radius: ${unsafeCSS(radii.md)} ${unsafeCSS(radii.md)} 0 0;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    flex-shrink: 0;
  }

  .pane-arrange-bar:hover,
  .pane-arrange-bar:focus-within {
    z-index: 20;
  }

  .pane-arrange-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .pane-move,
  .tint-picker,
  .tint-options {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    flex-shrink: 0;
  }

  .tint-picker {
    position: relative;
  }

  .native-pane-header .tint-options,
  .pane-arrange-bar .tint-options {
    position: absolute;
    top: calc(100% + 4px);
    right: 0;
    z-index: 30;
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.55);
  }

  .pane-grip {
    cursor: grab;
    color: ${unsafeCSS(colors.textSecondary)};
    padding: 0 3px;
    border-radius: ${unsafeCSS(radii.sm)};
    user-select: none;
  }

  .pane-grip:active {
    cursor: grabbing;
  }

  .pane-grip:focus-visible,
  .tint-option:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accent)};
    outline-offset: 1px;
  }

  .pane-move-btn {
    padding: 0 5px;
  }

  .tint-toggle {
    display: inline-flex;
    align-items: center;
    padding: 2px 4px;
  }

  .tint-options {
    padding: 2px 4px;
    border: 1px solid #2a2a44;
    border-radius: 999px;
    background: ${unsafeCSS(colors.bgBase)};
  }

  .tint-option {
    display: inline-flex;
    padding: 1px;
    border: 1px solid transparent;
    border-radius: 50%;
    background: transparent;
    cursor: pointer;
  }

  .tint-option[aria-pressed='true'] {
    border-color: ${unsafeCSS(colors.textPrimary)};
  }

  .tint-swatch {
    display: inline-block;
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: var(--swatch);
    box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.2);
  }

  .tint-swatch.none {
    background: linear-gradient(
      135deg,
      transparent 45%,
      ${unsafeCSS(colors.textMuted)} 45%,
      ${unsafeCSS(colors.textMuted)} 55%,
      transparent 55%
    );
    box-shadow: inset 0 0 0 1px ${unsafeCSS(colors.textMuted)};
  }
`;
