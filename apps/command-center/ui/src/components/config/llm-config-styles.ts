import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

import { configText } from './config-contrast.js';

export const llmConfigStyles = css`
  :host {
    display: block;
    padding: ${unsafeCSS(spacing.lg)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
  }
  h2 {
    margin: 0 0 ${unsafeCSS(spacing.md)} 0;
    font-size: 1.1rem;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  h3 {
    margin: ${unsafeCSS(spacing.lg)} 0 ${unsafeCSS(spacing.sm)} 0;
    font-size: 0.95rem;
    color: ${unsafeCSS(colors.textPrimary)};
  }

  .provider-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
    gap: ${unsafeCSS(spacing.md)};
  }
  .provider-card {
    background: ${unsafeCSS(colors.bgCard)};
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.md)};
    padding: ${unsafeCSS(spacing.md)};
  }
  .provider-card.active {
    border-color: ${unsafeCSS(colors.accent)};
  }
  .provider-name {
    font-weight: bold;
    margin-bottom: ${unsafeCSS(spacing.xs)};
  }
  .provider-status {
    font-size: 0.8rem;
    margin-bottom: ${unsafeCSS(spacing.sm)};
  }
  .status-ok {
    color: ${unsafeCSS(colors.statusOk)};
  }
  .status-none {
    color: ${unsafeCSS(configText.muted)};
  }

  .key-row {
    display: flex;
    gap: ${unsafeCSS(spacing.xs)};
    margin-bottom: ${unsafeCSS(spacing.xs)};
  }
  .key-input {
    flex: 1;
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.textPrimary)};
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.sm)};
    padding: 4px 8px;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 0.8rem;
  }
  button {
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.textPrimary)};
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.sm)};
    padding: 4px 12px;
    cursor: pointer;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 0.8rem;
  }
  button:hover {
    border-color: ${unsafeCSS(colors.accent)};
  }
  button.primary {
    background: ${unsafeCSS(colors.accentDim)};
    color: white;
    border-color: ${unsafeCSS(colors.accentDim)};
  }
  button:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .btn-row {
    display: flex;
    gap: ${unsafeCSS(spacing.xs)};
  }

  .test-result {
    margin-top: ${unsafeCSS(spacing.xs)};
    font-size: 0.8rem;
    padding: 4px 8px;
    border-radius: ${unsafeCSS(radii.sm)};
  }
  .test-ok {
    background: rgba(0, 255, 136, 0.1);
    color: ${unsafeCSS(colors.statusOk)};
  }
  .test-fail {
    background: rgba(255, 68, 68, 0.1);
    color: ${unsafeCSS(colors.statusFail)};
  }

  .tier-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.8rem;
    margin-top: ${unsafeCSS(spacing.sm)};
  }
  .tier-table th,
  .tier-table td {
    padding: 4px 8px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    text-align: left;
  }
  .tier-table th {
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  @media (max-width: 720px) {
    .tier-table {
      display: block;
      overflow-x: auto;
    }
  }
  .tier-input {
    width: 100%;
    min-width: 8rem;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 0.8rem;
  }

  .import-section {
    margin-top: ${unsafeCSS(spacing.lg)};
    padding: ${unsafeCSS(spacing.md)};
    background: ${unsafeCSS(colors.bgCard)};
    border-radius: ${unsafeCSS(radii.md)};
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
  }
  .import-row {
    display: flex;
    flex-wrap: wrap;
    gap: ${unsafeCSS(spacing.xs)};
    align-items: center;
    margin-top: ${unsafeCSS(spacing.xs)};
  }
  .import-status {
    font-size: 0.8rem;
    margin-top: ${unsafeCSS(spacing.xs)};
  }
`;
