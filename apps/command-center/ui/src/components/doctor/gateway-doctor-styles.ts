import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

export const gatewayDoctorStyles = css`
  :host {
    display: block;
    height: 100%;
    overflow: auto;
    padding: ${unsafeCSS(spacing.lg)};
    box-sizing: border-box;
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
  }
  .header {
    display: flex;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.md)};
    align-items: flex-start;
    margin-bottom: ${unsafeCSS(spacing.lg)};
  }
  h1 {
    margin: 0 0 6px;
    font-size: 24px;
  }
  .copy,
  .meta {
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    line-height: 1.5;
  }
  button {
    border: 1px solid ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.accent)}22;
    color: ${unsafeCSS(colors.accent)};
    border-radius: ${unsafeCSS(radii.md)};
    padding: 9px 12px;
    font: inherit;
    cursor: pointer;
    min-height: 44px;
  }
  button.secondary {
    border-color: ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textSecondary)};
    padding: 7px 10px;
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }
  button:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  .summary {
    display: flex;
    gap: ${unsafeCSS(spacing.sm)};
    margin-bottom: ${unsafeCSS(spacing.lg)};
    flex-wrap: wrap;
  }
  .pill {
    padding: 6px 10px;
    border-radius: 999px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgCard)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }
  .ok {
    color: ${unsafeCSS(colors.statusOk)};
  }
  .warn {
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .fail {
    color: ${unsafeCSS(colors.statusFail)};
  }
  .muted {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .section {
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgSurface)};
    border-radius: ${unsafeCSS(radii.lg)};
    margin-bottom: ${unsafeCSS(spacing.md)};
    overflow: hidden;
  }
  .section-title {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: ${unsafeCSS(spacing.md)};
    padding: ${unsafeCSS(spacing.md)};
    border-bottom: 1px solid ${unsafeCSS(colors.bgCard)};
    font-weight: 800;
  }
  .section-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    font-weight: 500;
  }
  .section-description {
    padding: 0 ${unsafeCSS(spacing.md)} ${unsafeCSS(spacing.md)};
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    line-height: 1.5;
  }
  .check {
    display: grid;
    grid-template-columns: 90px 180px 1fr;
    gap: ${unsafeCSS(spacing.md)};
    padding: ${unsafeCSS(spacing.md)};
    border-top: 1px solid ${unsafeCSS(colors.bgCard)};
    align-items: start;
  }
  .check:first-of-type {
    border-top: none;
  }
  .status {
    font-weight: 800;
    text-transform: uppercase;
  }
  .label {
    font-weight: 700;
  }
  .detail {
    color: ${unsafeCSS(colors.textSecondary)};
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  .hint {
    color: ${unsafeCSS(colors.accent)};
    margin-top: 6px;
  }
  .error {
    border: 1px solid ${unsafeCSS(colors.statusFail)}66;
    background: ${unsafeCSS(colors.statusFail)}18;
    color: ${unsafeCSS(colors.statusFail)};
    border-radius: ${unsafeCSS(radii.md)};
    padding: ${unsafeCSS(spacing.md)};
    margin-bottom: ${unsafeCSS(spacing.md)};
    overflow-wrap: anywhere;
    white-space: pre-line;
    line-height: 1.5;
  }
  .performance-table {
    width: 100%;
    border-spacing: 12px;
    text-align: left;
  }
  .performance-table td {
    vertical-align: top;
  }
  @media (max-width: 600px) {
    .check {
      grid-template-columns: auto minmax(0, 1fr);
      gap: ${unsafeCSS(spacing.sm)};
    }
    .detail {
      grid-column: 1 / -1;
    }
    .performance-table,
    .performance-table tbody,
    .performance-table tr,
    .performance-table td {
      display: block;
    }
    .performance-table thead {
      display: none;
    }
    .performance-table tr {
      padding: 12px 0;
      border-top: 1px solid ${unsafeCSS(colors.bgCardHover)};
    }
    .performance-table td {
      padding: 4px 0;
      overflow-wrap: anywhere;
    }
    .performance-table td[data-label]::before {
      content: attr(data-label) ': ';
      color: ${unsafeCSS(colors.textSecondary)};
    }
  }
  .section-placeholder {
    padding: ${unsafeCSS(spacing.md)};
    color: ${unsafeCSS(colors.textMuted)};
    line-height: 1.5;
  }
`;
