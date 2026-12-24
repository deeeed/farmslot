import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

const token = unsafeCSS;

export const runRecipeEvidenceStyles = css`
  :host {
    display: grid;
    gap: ${token(spacing.sm)};
    min-width: 0;
    font-size: ${token(fonts.sizeXs)};
    color: ${token(colors.textSecondary)};
  }
  :host > * {
    min-width: 0;
  }
  p {
    margin: 0;
    line-height: 1.5;
  }
  code,
  .path {
    font-family: ${token(fonts.mono)};
  }
  .path {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .note,
  .path {
    color: ${token(colors.textMuted)};
  }
  .warn {
    color: ${token(colors.statusWarn)};
  }
  a {
    color: ${token(colors.accent)};
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .spread {
    justify-content: space-between;
  }
  .chip {
    padding: 2px 8px;
    border-radius: ${token(radii.sm)};
    background: ${token(colors.bgCardHover)};
    max-width: 100%;
    box-sizing: border-box;
    overflow-wrap: anywhere;
  }
  .card {
    padding: ${token(spacing.sm)};
    border: 1px solid ${token(colors.bgCardHover)};
    border-radius: ${token(radii.md)};
    background: ${token(colors.bgCard)};
  }
  .list {
    display: grid;
    gap: 6px;
  }
  button.option {
    display: grid;
    gap: 4px;
    min-width: 0;
    padding: ${token(spacing.sm)};
    border: 1px solid ${token(colors.bgCardHover)};
    border-radius: ${token(radii.md)};
    background: ${token(colors.bgSurface)};
    color: ${token(colors.textPrimary)};
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  button.option[aria-pressed='true'] {
    border-color: ${token(colors.accent)};
    background: ${token(colors.accent)}16;
  }
  button.small {
    padding: 2px 10px;
    border: 1px solid ${token(colors.textMuted)}44;
    border-radius: 999px;
    background: transparent;
    color: ${token(colors.textMuted)};
    font: inherit;
    cursor: pointer;
  }
  button.small[aria-pressed='true'] {
    border-color: ${token(colors.accent)};
    background: ${token(colors.accent)}22;
    color: ${token(colors.accent)};
  }
  .preview {
    margin: ${token(spacing.sm)} 0;
    border: 1px solid ${token(colors.bgCardHover)};
    border-radius: ${token(radii.md)};
    background: ${token(colors.bgSurface)};
    overflow: hidden;
  }
  .preview > .row {
    flex-wrap: nowrap;
    padding: ${token(spacing.sm)};
    border-bottom: 1px solid ${token(colors.bgCardHover)};
  }
  .preview .body {
    margin: 0;
    padding: ${token(spacing.md)};
    max-height: 280px;
    overflow: auto;
  }
  @media (max-width: 700px) {
    button.small {
      min-height: 44px;
    }
  }
`;
