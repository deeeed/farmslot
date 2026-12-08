import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

/** Shared mode-tab switcher styles used by `<unified-session-launcher>` and `#native` launch view. */
export const unifiedLauncherModeTabStyles = css`
  .unified-launcher-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.sm)};
    margin-bottom: ${unsafeCSS(spacing.md)};
  }
  .unified-launcher-tabs {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 3px;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgInput)};
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
  }
  .unified-launcher-tab {
    appearance: none;
    border: 1px solid transparent;
    border-radius: ${unsafeCSS(radii.sm)};
    background: transparent;
    color: ${unsafeCSS(colors.textSecondary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 600;
    padding: 5px 12px;
    cursor: pointer;
    transition:
      background 0.14s ease,
      color 0.14s ease,
      border-color 0.14s ease;
  }
  .unified-launcher-tab:hover:not(:disabled) {
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .unified-launcher-tab[aria-selected='true'] {
    background: ${unsafeCSS(colors.bgSurface)};
    border-color: ${unsafeCSS(colors.accent)}66;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .unified-launcher-tab:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
  .unified-launcher-slot-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 8px;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgCard)};
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    color: ${unsafeCSS(colors.textSecondary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 11px;
  }
`;

export const unifiedSessionLauncherStyles = [
  unifiedLauncherModeTabStyles,
  css`
    :host {
      display: block;
      font-family: ${unsafeCSS(fonts.mono)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .launcher-form {
      display: flex;
      flex-direction: column;
      gap: ${unsafeCSS(spacing.md)};
    }
    .folder-banner {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: ${unsafeCSS(spacing.xs)};
      padding: 6px 10px;
      border-radius: ${unsafeCSS(radii.sm)};
      background: ${unsafeCSS(colors.bgCard)};
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .folder-banner-label {
      color: ${unsafeCSS(colors.textMuted)};
      text-transform: uppercase;
      font-size: 10px;
      letter-spacing: 0.4px;
    }
    .folder-banner-cwd {
      color: ${unsafeCSS(colors.textPrimary)};
      overflow-wrap: anywhere;
    }
    .folder-banner-node {
      margin-left: auto;
      font-size: 10px;
      color: ${unsafeCSS(colors.textMuted)};
    }
    .field {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .field label,
    .field-heading {
      font-size: 10px;
      color: ${unsafeCSS(colors.textMuted)};
      text-transform: uppercase;
      letter-spacing: 0.4px;
    }
    .field-label--prompt {
      font-size: ${unsafeCSS(fonts.sizeSm)};
      text-transform: none;
      letter-spacing: normal;
      color: ${unsafeCSS(colors.textPrimary)};
      font-weight: 600;
    }
    .field input,
    .field select,
    .field textarea {
      background: ${unsafeCSS(colors.bgInput)};
      color: ${unsafeCSS(colors.textPrimary)};
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 4px;
      padding: 7px 9px;
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      outline: none;
      box-sizing: border-box;
      width: 100%;
    }
    .field textarea {
      min-height: 92px;
      resize: vertical;
      line-height: 1.45;
    }
    .field input:focus,
    .field select:focus,
    .field textarea:focus {
      border-color: ${unsafeCSS(colors.accent)};
    }
    .field-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: ${unsafeCSS(spacing.md)};
    }
    .flow-list {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .flow-chip {
      appearance: none;
      padding: 5px 10px;
      border-radius: ${unsafeCSS(radii.sm)};
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      background: ${unsafeCSS(colors.bgInput)};
      color: ${unsafeCSS(colors.textSecondary)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      font-weight: 600;
      cursor: pointer;
    }
    .flow-chip:hover:not(:disabled) {
      border-color: ${unsafeCSS(colors.accent)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .flow-chip[aria-pressed='true'] {
      border-color: ${unsafeCSS(colors.accent)};
      background: ${unsafeCSS(colors.accent)}22;
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .flow-chip:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    .flow-description {
      font-size: ${unsafeCSS(fonts.sizeXs)};
      color: ${unsafeCSS(colors.textSecondary)};
      line-height: 1.4;
    }
    .flow-status {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: ${unsafeCSS(spacing.sm)};
      padding: 8px 10px;
      border-radius: 4px;
      background: ${unsafeCSS(colors.bgCard)};
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .transport-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
    }
    .pinned-hint {
      font-size: 11px;
      color: ${unsafeCSS(colors.textMuted)};
    }
    .error {
      color: ${unsafeCSS(colors.statusFail)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: ${unsafeCSS(spacing.sm)};
      margin-top: 4px;
    }
    .btn {
      padding: 6px 12px;
      border-radius: 4px;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      background: ${unsafeCSS(colors.bgInput)};
      color: ${unsafeCSS(colors.textSecondary)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      font-weight: 600;
      cursor: pointer;
    }
    .btn:hover:not(:disabled) {
      border-color: ${unsafeCSS(colors.accent)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .btn--primary {
      background: ${unsafeCSS(colors.accent)};
      border-color: ${unsafeCSS(colors.accent)};
      color: #fff;
    }
    .btn--small {
      padding: 3px 8px;
      font-size: 11px;
    }
    .btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    @media (max-width: 520px) {
      .field-grid {
        grid-template-columns: 1fr;
      }
    }
  `,
];
