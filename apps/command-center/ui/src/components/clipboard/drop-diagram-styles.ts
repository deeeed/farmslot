import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

const border = unsafeCSS(`1px solid ${colors.bgCardHover}`);

/** Bars, buttons and states shared by the change stepper and the diagram editor. */
export const dropToolStyles = css`
  :host {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 0;
    min-height: 0;
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 12px;
  }
  .bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
    padding: 8px 16px;
    border-bottom: ${border};
  }
  .grow {
    margin-right: auto;
  }
  .muted {
    color: ${unsafeCSS(colors.textSecondary)};
  }
  button,
  select {
    font: inherit;
    font-weight: 600;
    color: ${unsafeCSS(colors.textPrimary)};
    background: ${unsafeCSS(colors.bgCard)};
    border: ${border};
    border-radius: ${unsafeCSS(radii.sm)};
    padding: 5px 10px;
    max-width: 100%;
    cursor: pointer;
  }
  button:hover:not(:disabled),
  select:hover:not(:disabled) {
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  button:disabled,
  select:disabled {
    opacity: 0.45;
    cursor: default;
  }
  button:focus-visible,
  select:focus-visible,
  textarea:focus-visible,
  .lines:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accent)};
    outline-offset: -1px;
  }
  .message {
    padding: 8px 16px;
    overflow-wrap: anywhere;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .message[data-tone='error'] {
    color: ${unsafeCSS(colors.statusFail)};
  }
  .message[data-tone='stale'] {
    color: ${unsafeCSS(colors.statusWarn)};
  }
`;

export const dropDiagramStyles = css`
  .panes {
    flex: 1;
    min-height: 0;
    overflow: auto;
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(320px, 100%), 1fr));
  }
  textarea {
    box-sizing: border-box;
    width: 100%;
    min-height: 240px;
    padding: 12px 16px;
    resize: vertical;
    border: 0;
    border-right: ${border};
    background: ${unsafeCSS(colors.bgSidebar)};
    color: inherit;
    font: inherit;
    line-height: 1.5;
    tab-size: 2;
  }
  textarea:read-only {
    opacity: 0.7;
  }
  .preview {
    min-width: 0;
    min-height: 160px;
    padding: 12px;
    overflow: auto;
    text-align: center;
  }
  .preview .message {
    text-align: left;
    white-space: pre-wrap;
  }
  .preview img {
    max-width: 100%;
    height: auto;
  }
  .preview img[data-outdated] {
    opacity: 0.35;
  }
`;
