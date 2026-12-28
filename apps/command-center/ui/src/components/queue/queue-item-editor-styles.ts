import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

export const queueItemEditorStyles = css`
  dialog {
    box-sizing: border-box;
    width: min(860px, calc(100vw - 16px));
    max-width: none;
    max-height: calc(100dvh - 32px);
    padding: 0;
    overflow: hidden;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.lg)};
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }
  dialog::backdrop {
    background: rgb(0 0 0 / 55%);
  }
  form {
    display: flex;
    flex-direction: column;
    max-height: calc(100dvh - 34px);
  }
  header,
  footer {
    display: flex;
    align-items: center;
    gap: ${unsafeCSS(spacing.md)};
    padding: ${unsafeCSS(spacing.md)} ${unsafeCSS(spacing.lg)};
  }
  header {
    justify-content: space-between;
    border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
  }
  footer {
    flex-wrap: wrap;
    justify-content: flex-end;
    border-top: 1px solid ${unsafeCSS(colors.bgCardHover)};
  }
  h2,
  h3 {
    margin: 0;
    font-size: inherit;
    overflow-wrap: anywhere;
  }
  h3 {
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .body {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: ${unsafeCSS(spacing.xl)};
    padding: ${unsafeCSS(spacing.lg)};
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  section {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: ${unsafeCSS(spacing.md)};
  }
  .pair {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 110px;
    gap: ${unsafeCSS(spacing.md)};
  }
  label {
    display: grid;
    gap: 4px;
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  label.check {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  input:not([type='checkbox']) {
    box-sizing: border-box;
    width: 100%;
    padding: 8px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgBase)};
    color: ${unsafeCSS(colors.textPrimary)};
    font: inherit;
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }
  p {
    margin: 0;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    overflow-wrap: anywhere;
  }
  .error {
    color: ${unsafeCSS(colors.statusFail)};
  }
  .warn {
    color: ${unsafeCSS(colors.statusWarn)};
  }
  footer .error,
  footer .warn {
    flex: 1 1 200px;
  }
  .choice-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  button {
    padding: 7px 12px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.textSecondary)};
    font: inherit;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    cursor: pointer;
  }
  button:hover:not(:disabled) {
    background: ${unsafeCSS(colors.bgCardHover)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  button:focus-visible,
  input:focus-visible,
  a:focus-visible,
  summary:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accent)};
    outline-offset: 1px;
  }
  button.active,
  button.primary {
    border-color: ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.accent)};
  }
  button:disabled,
  input:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  dl {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: 4px 12px;
    margin: 0;
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  dt {
    color: ${unsafeCSS(colors.textMuted)};
  }
  dd {
    margin: 0;
    overflow-wrap: anywhere;
  }
  pre {
    max-height: 240px;
    margin: 0;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font: inherit;
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  summary {
    cursor: pointer;
  }
  summary:hover {
    color: ${unsafeCSS(colors.accent)};
  }
  a {
    color: ${unsafeCSS(colors.accent)};
  }
  a:hover {
    color: ${unsafeCSS(colors.textPrimary)};
  }
  slot-choice-list {
    --slot-choice-list-max-height: 240px;
  }
  source-status-panel {
    margin: 0;
  }
  @media (max-width: 600px) {
    slot-choice-list {
      --slot-choice-meta-width: 0px;
    }
  }
`;
