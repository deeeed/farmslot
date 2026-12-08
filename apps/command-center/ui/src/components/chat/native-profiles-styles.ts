import { css, unsafeCSS } from 'lit';

import { colors, radii } from '../../styles/theme-tokens.js';

export const nativeProfilesStyles = css`
  :host {
    display: block;
    margin: 0;
    font: inherit;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .profiles-root {
    margin: 12px 0;
  }
  label {
    display: grid;
    gap: 6px;
    margin: 8px 0;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  input,
  button {
    color: ${unsafeCSS(colors.textPrimary)};
    background: ${unsafeCSS(colors.bgInput)};
    border: 1px solid #323252;
    border-radius: ${unsafeCSS(radii.md)};
    padding: 7px 10px;
    font: inherit;
  }
  input::placeholder {
    color: ${unsafeCSS(colors.textSecondary)};
    opacity: 0.72;
  }
  input {
    width: 100%;
    box-sizing: border-box;
  }
  button {
    background: ${unsafeCSS(colors.bgCard)};
    cursor: pointer;
  }
  button:hover:not(:disabled) {
    border-color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  button:focus-visible,
  input:focus-visible,
  summary:focus-visible,
  .manage-profiles-link:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accentHover)};
    outline-offset: 2px;
  }
  button:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  sleek-select {
    width: 100%;
  }
  .row {
    display: flex;
    gap: 8px;
    align-items: center;
    flex-wrap: wrap;
  }
  .read-feedback {
    display: grid;
    grid-template-rows: auto minmax(0, 1fr);
    gap: 4px;
    align-items: start;
    min-block-size: 0;
    margin-block: 8px;
  }
  .read-feedback button {
    justify-self: start;
  }
  .read-feedback p {
    align-self: stretch;
    margin: 0;
    overflow: auto;
    overflow-wrap: anywhere;
  }
  .error {
    color: #ff9292;
  }
  p {
    font-size: 12px;
  }
  pre {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-size: 11px;
  }
  details {
    margin-top: 8px;
  }
  summary {
    cursor: pointer;
  }
  .manage-profiles-link {
    display: inline-block;
    margin-top: 4px;
    font-size: 12px;
    color: ${unsafeCSS(colors.textSecondary)};
    text-decoration: none;
  }
  .manage-profiles-link:hover {
    color: ${unsafeCSS(colors.accent)};
    text-decoration: underline;
  }
`;
