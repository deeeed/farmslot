import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii } from '../../styles/theme-tokens.js';

/** Shared by a member's pages and the panel where a team owner answers their requests. */
export const memberStyles = css`
  :host {
    display: block;
    min-width: 0;
    color: ${unsafeCSS(colors.textPrimary)};
    font: 13px/1.5 ${unsafeCSS(fonts.mono)};
  }
  h2 {
    margin: 0 0 8px;
    font-size: 14px;
  }
  p {
    margin: 0 0 8px;
  }
  a {
    color: ${unsafeCSS(colors.accentHover)};
  }
  ul {
    list-style: none;
    margin: 0 0 20px;
    padding: 0;
  }
  li {
    padding: 12px 0;
    border-bottom: 1px solid #303047;
    overflow-wrap: anywhere;
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 12px;
  }
  .row > .main {
    flex: 1 1 320px;
    min-width: 0;
  }
  .muted {
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: 12px;
  }
  .note {
    margin: 6px 0 0;
    padding-left: 10px;
    border-left: 2px solid #62627a;
    white-space: pre-wrap;
  }
  .error {
    color: ${unsafeCSS(colors.statusFail)};
  }
  button,
  select,
  textarea {
    font: inherit;
    color: inherit;
    background: ${unsafeCSS(colors.bgCard)};
    border: 1px solid #62627a;
    border-radius: ${unsafeCSS(radii.sm)};
    padding: 6px 12px;
  }
  button {
    cursor: pointer;
  }
  button:disabled {
    cursor: default;
    opacity: 0.6;
  }
  button[aria-current='page'] {
    border-color: ${unsafeCSS(colors.accentHover)};
    background: #29294d;
  }
  button:focus-visible,
  a:focus-visible,
  select:focus-visible,
  textarea:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accentHover)};
    outline-offset: 1px;
  }
  textarea {
    display: block;
    box-sizing: border-box;
    width: 100%;
    margin: 8px 0;
  }
`;
