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
  .session-cost-pill {
    display: inline-flex;
    align-items: center;
    padding: 3px 9px;
    border-radius: 999px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  button.session-cost-pill {
    cursor: pointer;
  }
  button.session-cost-pill:hover {
    border-color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .session-cost-pill[data-cost-source='estimated'] {
    color: ${unsafeCSS(colors.textSecondary)};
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
  .analytics-section-heading {
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: ${unsafeCSS(colors.textMuted)};
  }
  .analytics-lifetime-grid {
    display: grid;
    gap: 4px;
    margin: 0;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-variant-numeric: tabular-nums;
  }
  .analytics-lifetime-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
  }
  .analytics-lifetime-row dt {
    color: ${unsafeCSS(colors.textSecondary)};
    margin: 0;
  }
  .analytics-lifetime-row dd {
    color: ${unsafeCSS(colors.textPrimary)};
    font-weight: 600;
    margin: 0;
    text-align: right;
  }
  /* Quiet inline top-of-timeline history loader banner */
  .earlier-history-banner {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px 10px;
    margin: 0 0 10px;
    padding: 6px 10px;
    border-radius: 6px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: rgba(255, 255, 255, 0.025);
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-variant-numeric: tabular-nums;
  }
  .earlier-history-label {
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .earlier-history-error {
    color: ${unsafeCSS(colors.statusFail)};
  }
  .earlier-history-actions {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
  .earlier-history-btn {
    padding: 3px 8px;
    border-radius: 5px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 500;
    cursor: pointer;
  }
  .earlier-history-btn:hover:not(:disabled) {
    border-color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  /* Subtle inline horizontal compaction divider */
  article.compaction {
    margin: 10px 0;
  }
  .compaction-divider {
    display: flex;
    align-items: center;
    gap: 10px;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-variant-numeric: tabular-nums;
  }
  .compaction-divider::before,
  .compaction-divider::after {
    content: '';
    flex: 1;
    height: 1px;
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .compaction-divider-label {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
`;
