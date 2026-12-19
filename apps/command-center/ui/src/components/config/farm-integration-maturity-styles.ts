import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

import { configText } from './config-contrast.js';

export const farmIntegrationMaturityStyles = css`
  :host {
    display: block;
    font-family: ${unsafeCSS(fonts.mono)};
    color: ${unsafeCSS(colors.textPrimary)};
  }

  .fm-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.md)};
    flex-wrap: wrap;
    margin-bottom: ${unsafeCSS(spacing.lg)};
  }

  .fm-title-group {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .fm-title {
    margin: 0;
    font-size: ${unsafeCSS(fonts.sizeLg)};
    color: ${unsafeCSS(colors.textPrimary)};
  }

  .fm-subtitle {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(configText.muted)};
  }

  .fm-header-actions {
    display: flex;
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
    flex-wrap: wrap;
  }

  .fm-summary-pill {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    padding: 2px 7px;
    border-radius: 10px;
    border: 1px solid ${unsafeCSS(colors.bgCard)};
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.textSecondary)};
    cursor: help;
  }

  .fm-btn {
    padding: 4px 10px;
    border-radius: ${unsafeCSS(radii.sm)};
    border: 1px solid ${unsafeCSS(colors.accent)};
    background: transparent;
    color: ${unsafeCSS(configText.accent)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    cursor: pointer;
    transition: background 0.15s;
  }

  .fm-btn:hover {
    background: ${unsafeCSS(colors.accent)}22;
  }

  .fm-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .fm-btn.secondary {
    border-color: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textSecondary)};
  }

  .fm-btn.secondary:hover {
    background: ${unsafeCSS(colors.bgCard)};
  }

  .fm-guide {
    margin-bottom: ${unsafeCSS(spacing.lg)};
    padding: ${unsafeCSS(spacing.md)};
    border-radius: ${unsafeCSS(radii.md)};
    border: 1px solid ${unsafeCSS(colors.bgCard)};
    background: ${unsafeCSS(colors.bgSurface)};
    display: flex;
    flex-direction: column;
    gap: ${unsafeCSS(spacing.md)};
  }

  .fm-guide-head {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .fm-guide-title {
    font-size: ${unsafeCSS(fonts.sizeSm)};
    font-weight: 700;
    color: ${unsafeCSS(colors.textPrimary)};
  }

  .fm-guide-intro {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(configText.muted)};
    line-height: 1.45;
  }

  .fm-guide-table-wrap {
    overflow-x: auto;
  }

  .fm-guide-table {
    width: 100%;
    border-collapse: collapse;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    line-height: 1.45;
  }

  .fm-guide-table th {
    text-align: left;
    font-weight: 600;
    color: ${unsafeCSS(configText.muted)};
    text-transform: uppercase;
    letter-spacing: 0.04em;
    padding: 6px 8px;
    border-bottom: 1px solid ${unsafeCSS(colors.bgCard)};
    white-space: nowrap;
  }

  .fm-guide-table td {
    padding: 7px 8px;
    border-bottom: 1px solid ${unsafeCSS(colors.bgCard)}66;
    color: ${unsafeCSS(colors.textSecondary)};
    vertical-align: top;
  }

  .fm-guide-table tbody tr:last-child td {
    border-bottom: none;
  }

  .fm-guide-level-cell {
    white-space: nowrap;
    width: 1%;
  }

  .fm-guide-cap-name {
    margin-top: 3px;
    color: ${unsafeCSS(configText.muted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }

  .fm-guide-tutorial {
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    border-radius: ${unsafeCSS(radii.sm)};
    border: 1px solid ${unsafeCSS(colors.bgCard)};
    background: ${unsafeCSS(colors.bgInput)};
  }

  .fm-guide-tutorial-title {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 700;
    color: ${unsafeCSS(colors.textPrimary)};
    margin-bottom: 6px;
  }

  .fm-guide-steps {
    margin: 0;
    padding-left: 18px;
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    line-height: 1.5;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .fm-guide-steps strong {
    color: ${unsafeCSS(colors.textPrimary)};
  }

  .fm-list {
    display: flex;
    flex-direction: column;
    gap: ${unsafeCSS(spacing.md)};
  }

  .fm-card {
    border: 1px solid ${unsafeCSS(colors.bgCard)};
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgSurface)};
    padding: ${unsafeCSS(spacing.md)};
  }

  .fm-card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.md)};
    flex-wrap: wrap;
    margin-bottom: ${unsafeCSS(spacing.sm)};
  }

  .fm-card-identity {
    display: flex;
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
    flex-wrap: wrap;
  }

  .fm-project-name {
    font-size: ${unsafeCSS(fonts.sizeMd)};
    font-weight: 700;
    color: ${unsafeCSS(colors.textPrimary)};
    background: transparent;
    border: none;
    padding: 0;
    font-family: ${unsafeCSS(fonts.mono)};
    cursor: pointer;
    text-align: left;
  }

  .fm-project-name:hover {
    color: ${unsafeCSS(configText.accent)};
    text-decoration: underline;
  }

  .fm-project-name.static {
    cursor: default;
  }

  .fm-project-name.static:hover {
    color: ${unsafeCSS(colors.textPrimary)};
    text-decoration: none;
  }

  .fm-level-badge {
    display: inline-block;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 700;
    padding: 2px 8px;
    border-radius: 10px;
    border: 1px solid transparent;
    cursor: help;
  }

  .fm-level-badge.ok {
    color: ${unsafeCSS(colors.statusOk)};
    background: ${unsafeCSS(colors.statusOk)}1a;
    border-color: ${unsafeCSS(colors.statusOk)}55;
  }

  .fm-level-badge.warn {
    color: ${unsafeCSS(colors.statusWarn)};
    background: ${unsafeCSS(colors.statusWarn)}1a;
    border-color: ${unsafeCSS(colors.statusWarn)}55;
  }

  .fm-level-badge.fail {
    color: ${unsafeCSS(colors.statusFail)};
    background: ${unsafeCSS(colors.statusFail)}1a;
    border-color: ${unsafeCSS(colors.statusFail)}55;
  }

  .fm-level-badge.muted {
    color: ${unsafeCSS(configText.muted)};
    background: ${unsafeCSS(colors.bgInput)};
    border-color: ${unsafeCSS(colors.bgCard)};
    cursor: default;
  }

  .fm-slots-meta {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(configText.muted)};
  }

  .fm-card-actions {
    display: flex;
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
  }

  .fm-pills {
    display: flex;
    flex-wrap: wrap;
    gap: ${unsafeCSS(spacing.sm)};
    margin: ${unsafeCSS(spacing.sm)} 0;
  }

  .fm-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    padding: 3px 8px;
    border-radius: ${unsafeCSS(radii.sm)};
    border: 1px solid transparent;
    cursor: pointer;
    background: ${unsafeCSS(colors.bgInput)};
  }

  .fm-pill.ok {
    color: ${unsafeCSS(colors.statusOk)};
    border-color: ${unsafeCSS(colors.statusOk)}44;
    background: ${unsafeCSS(colors.statusOk)}12;
  }

  .fm-pill.warn {
    color: ${unsafeCSS(colors.statusWarn)};
    border-color: ${unsafeCSS(colors.statusWarn)}55;
    background: ${unsafeCSS(colors.statusWarn)}14;
  }

  .fm-pill.fail {
    color: ${unsafeCSS(colors.statusFail)};
    border-color: ${unsafeCSS(colors.statusFail)}55;
    background: ${unsafeCSS(colors.statusFail)}14;
  }

  .fm-pill.muted {
    color: ${unsafeCSS(configText.muted)};
    border-color: ${unsafeCSS(colors.bgCard)};
    background: ${unsafeCSS(colors.bgInput)};
  }

  .fm-pack-error {
    margin: ${unsafeCSS(spacing.sm)} 0;
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    border-radius: ${unsafeCSS(radii.sm)};
    border: 1px solid ${unsafeCSS(colors.statusFail)}66;
    background: ${unsafeCSS(colors.statusFail)}14;
    color: ${unsafeCSS(colors.statusFail)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }

  .fm-next-steps {
    margin-top: ${unsafeCSS(spacing.sm)};
    padding-top: ${unsafeCSS(spacing.sm)};
    border-top: 1px solid ${unsafeCSS(colors.bgCard)};
  }

  .fm-next-title {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(configText.muted)};
    text-transform: uppercase;
    letter-spacing: 0.05em;
    margin-bottom: 4px;
  }

  .fm-next-list {
    margin: 0;
    padding-left: 16px;
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    line-height: 1.5;
  }

  .fm-all-ready {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.statusOk)};
  }

  .fm-details {
    margin-top: ${unsafeCSS(spacing.sm)};
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    border-radius: ${unsafeCSS(radii.sm)};
    border: 1px solid ${unsafeCSS(colors.bgCard)};
    background: ${unsafeCSS(colors.bgInput)};
    display: flex;
    flex-direction: column;
    gap: ${unsafeCSS(spacing.sm)};
  }

  .fm-detail-row {
    display: flex;
    flex-direction: column;
    gap: 2px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    padding-bottom: ${unsafeCSS(spacing.xs)};
    border-bottom: 1px solid ${unsafeCSS(colors.bgCard)}66;
  }

  .fm-detail-row:last-child {
    border-bottom: none;
    padding-bottom: 0;
  }

  .fm-detail-head {
    display: flex;
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-weight: 600;
  }

  .fm-detail-summary {
    color: ${unsafeCSS(colors.textSecondary)};
  }

  .fm-detail-why {
    color: ${unsafeCSS(configText.muted)};
    line-height: 1.45;
  }

  .fm-detail-why.gap {
    color: ${unsafeCSS(colors.textSecondary)};
  }

  .fm-detail-why-label {
    color: ${unsafeCSS(configText.muted)};
    font-weight: 600;
  }

  .fm-detail-missing {
    color: ${unsafeCSS(colors.statusFail)};
  }

  .fm-detail-present {
    color: ${unsafeCSS(configText.muted)};
  }

  .fm-empty,
  .fm-error {
    padding: ${unsafeCSS(spacing.xl)};
    text-align: center;
    font-size: ${unsafeCSS(fonts.sizeSm)};
    color: ${unsafeCSS(configText.muted)};
  }

  .fm-error {
    color: ${unsafeCSS(colors.statusFail)};
  }
`;
