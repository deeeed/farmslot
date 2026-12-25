import { css, unsafeCSS } from 'lit';

import {
  controlAccentDeclarations,
  controlDangerDeclarations,
  controlDeclarations,
  controlDisabledDeclarations,
  controlFocusDeclarations,
  controlHoverDeclarations,
} from '../../../styles/control-styles.js';
import { colors, fonts, radii } from '../../../styles/theme-tokens.js';

export const workspaceTerminalStyles = css`
  :host {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
    min-width: 0;
    overflow-y: auto;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding: 6px 8px;
    border-bottom: 1px solid #1e1e36;
    flex-shrink: 0;
    min-width: 0;
  }
  .end {
    margin-left: auto;
  }
  button,
  input {
    font: inherit;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    ${unsafeCSS(controlDeclarations)}
    border-radius: ${unsafeCSS(radii.sm)};
    padding: 4px 8px;
    min-width: 0;
  }
  input {
    background: ${unsafeCSS(colors.bgInput)};
  }
  input::placeholder {
    color: ${unsafeCSS(colors.textMuted)};
    opacity: 1;
  }
  button {
    cursor: pointer;
  }
  button[aria-pressed='true'] {
    ${unsafeCSS(controlAccentDeclarations)}
  }
  button.danger {
    ${unsafeCSS(controlDangerDeclarations)}
  }
  button:hover:not(:disabled) {
    ${unsafeCSS(controlHoverDeclarations)}
  }
  button:focus-visible,
  input:focus-visible {
    ${unsafeCSS(controlFocusDeclarations)}
  }
  button:disabled {
    ${unsafeCSS(controlDisabledDeclarations)}
  }
  .link {
    max-width: 240px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .target {
    flex: 1 1 120px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .meta,
  .empty {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .empty {
    padding: 16px;
    line-height: 1.6;
  }
  [role='alert'] {
    color: ${unsafeCSS(colors.statusFail)};
    overflow-wrap: anywhere;
  }
  .picker {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px;
    max-height: 45%;
    border-bottom: 1px solid #1e1e36;
    flex-shrink: 0;
    min-height: 0;
  }
  .options {
    display: grid;
    gap: 2px;
    overflow-y: auto;
  }
  .option {
    display: grid;
    gap: 2px;
    text-align: left;
    overflow: hidden;
  }
  .option span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* On a phone the bars take most of the height; scroll to the terminal rather than crush it. */
  terminal-view {
    flex: 1 0 220px;
    min-height: 0;
  }
`;
