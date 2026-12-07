import { css, unsafeCSS } from 'lit';

import { colors, fonts } from '../../styles/theme-tokens.js';

export const nativeSessionAnalyticsStyles = css`
  .analytics-section {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding-top: 6px;
    border-top: 1px solid ${unsafeCSS(colors.bgCardHover)};
  }
  .analytics-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-variant-numeric: tabular-nums;
  }
  .analytics-cost-value {
    font-size: ${unsafeCSS(fonts.sizeSm)};
    font-weight: 700;
    color: ${unsafeCSS(colors.textPrimary)};
    font-variant-numeric: tabular-nums;
  }
  .analytics-cache-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    background: ${unsafeCSS(colors.bgCard)};
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .analytics-cache-pill[data-tone='good'] {
    border-color: rgba(34, 197, 94, 0.45);
    color: ${unsafeCSS(colors.statusOk)};
  }
  .analytics-cache-pill[data-tone='fair'] {
    border-color: rgba(245, 158, 11, 0.5);
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .analytics-cache-pill[data-tone='low'] {
    border-color: rgba(239, 68, 68, 0.5);
    color: ${unsafeCSS(colors.statusFail)};
  }
  .analytics-token-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 12px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textSecondary)};
    font-variant-numeric: tabular-nums;
  }
  .analytics-token-item strong {
    color: ${unsafeCSS(colors.textPrimary)};
    font-weight: 600;
  }
  .analytics-muted {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .analytics-subagent-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 0;
    padding: 0;
    list-style: none;
    max-height: 140px;
    overflow-y: auto;
  }
  .analytics-subagent-item {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .analytics-subagent-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .analytics-subagent-detail {
    color: ${unsafeCSS(colors.textSecondary)};
    flex-shrink: 0;
    font-variant-numeric: tabular-nums;
  }
`;
