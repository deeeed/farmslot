import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

export const executionPlanStyles = css`
  /* The app shell's .fa-screen-body clips its children (overflow: hidden), so #plan owns its
     scrolling: a bounded vertical scroll container for every tab (Graph, Queue, Ideas). */
  :host {
    /* What stays pinned below the summary strip starts here. */
    --plan-sticky-top: 70px;
    display: block;
    flex: 1 1 auto;
    height: 100%;
    min-height: 0;
    overflow-x: hidden;
    overflow-y: auto;
    font-family: ${unsafeCSS(fonts.mono)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .plan-shell {
    display: grid;
    /* Wide boards scroll inside their own frame instead of widening the page. */
    grid-template-columns: minmax(0, 1fr);
    gap: ${unsafeCSS(spacing.md)};
    padding: ${unsafeCSS(spacing.md)};
    /* Clearance so the fixed Co-Pilot button never covers the last inspector rows. */
    padding-bottom: 72px;
    max-width: 1480px;
    margin: 0 auto;
  }
  .strip {
    position: sticky;
    top: 0;
    z-index: 6;
    display: grid;
    gap: ${unsafeCSS(spacing.sm)};
    border: 1px solid ${unsafeCSS(colors.textMuted)}28;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgCard)};
    padding: ${unsafeCSS(spacing.md)};
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.25);
  }
  @media (max-width: 720px) {
    :host {
      --plan-sticky-top: 8px;
    }
    .strip {
      position: static;
    }
  }
  .strip-top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.sm)};
  }
  .strip-actions {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
  }
  .strip-metrics {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
  }
  .metric-block {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 5px 10px;
    border-radius: ${unsafeCSS(radii.sm)};
    border: 1px solid ${unsafeCSS(colors.textMuted)}24;
    background: ${unsafeCSS(colors.bgSurface)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .metric-label {
    color: ${unsafeCSS(colors.textMuted)};
    text-transform: uppercase;
    letter-spacing: 0.04em;
    font-size: 10px;
  }
  .metric-val {
    font-weight: 700;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .metric-val.accent {
    color: ${unsafeCSS(colors.accent)};
  }
  .metric-val.warn {
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .metric-val.ok {
    color: ${unsafeCSS(colors.statusOk)};
  }
  .constrained-badge {
    padding: 2px 7px;
    border-radius: 999px;
    background: ${unsafeCSS(colors.accent)}1f;
    border: 1px solid ${unsafeCSS(colors.accent)}55;
    color: ${unsafeCSS(colors.accent)};
    font-size: 10px;
    font-weight: 700;
  }
  .afk-toggle {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 6px 12px;
    border-radius: ${unsafeCSS(radii.sm)};
    border: 1px solid ${unsafeCSS(colors.textMuted)}38;
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.textPrimary)};
    font: inherit;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 700;
    cursor: pointer;
    text-decoration: none;
  }
  .afk-toggle[data-active='true'] {
    border-color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.accent)}22;
    color: ${unsafeCSS(colors.accent)};
  }
  .afk-hint {
    color: ${unsafeCSS(colors.accent)};
    font-size: 11px;
  }
  .slot-pill-meta {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .digest-card {
    border: 1px solid ${unsafeCSS(colors.accent)}3a;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgCard)};
    padding: ${unsafeCSS(spacing.md)};
    display: grid;
    gap: ${unsafeCSS(spacing.sm)};
  }
  .digest-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.sm)};
    flex-wrap: wrap;
  }
  .digest-title {
    font-size: ${unsafeCSS(fonts.sizeSm)};
    font-weight: 700;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .digest-stats {
    display: flex;
    flex-wrap: wrap;
    gap: ${unsafeCSS(spacing.sm)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .digest-stat strong {
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .digest-stat.ok strong {
    color: ${unsafeCSS(colors.statusOk)};
  }
  .digest-stat.fail strong {
    color: ${unsafeCSS(colors.statusFail)};
  }
  .digest-decisions {
    display: grid;
    gap: 6px;
    margin-top: 4px;
  }
  .digest-decision-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    padding: 6px 8px;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
    border: 1px solid ${unsafeCSS(colors.statusWarn)}3a;
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .tabs-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.sm)};
    border-bottom: 1px solid ${unsafeCSS(colors.textMuted)}24;
    padding-bottom: 6px;
    flex-wrap: wrap;
  }
  .tabs {
    display: inline-flex;
    gap: 6px;
  }
  .tab-btn {
    padding: 6px 14px;
    border-radius: ${unsafeCSS(radii.sm)};
    border: 1px solid transparent;
    background: transparent;
    color: ${unsafeCSS(colors.textMuted)};
    font: inherit;
    font-size: ${unsafeCSS(fonts.sizeSm)};
    font-weight: 700;
    cursor: pointer;
  }
  .tab-btn:hover {
    color: ${unsafeCSS(colors.textPrimary)};
    background: ${unsafeCSS(colors.bgSurface)};
  }
  .tab-btn.active {
    color: ${unsafeCSS(colors.accent)};
    border-color: ${unsafeCSS(colors.accent)}66;
    background: ${unsafeCSS(colors.accent)}18;
  }
  .queue-section {
    display: grid;
    gap: ${unsafeCSS(spacing.md)};
  }
  .multiplexer-panel {
    display: grid;
    gap: ${unsafeCSS(spacing.sm)};
    border: 1px solid ${unsafeCSS(colors.textMuted)}24;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgCard)};
    padding: ${unsafeCSS(spacing.md)};
  }
  .lane-title {
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: ${unsafeCSS(colors.textMuted)};
    margin: 4px 0 2px;
  }
  .lane-title.restore {
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .lane-rows {
    display: grid;
    gap: 6px;
  }
  .lane-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.sm)};
    flex-wrap: wrap;
    padding: 8px 10px;
    border-radius: ${unsafeCSS(radii.sm)};
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    background: ${unsafeCSS(colors.bgSurface)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .lane-row.restore {
    border-color: ${unsafeCSS(colors.statusWarn)}55;
  }
  .lane-main {
    display: grid;
    gap: 2px;
    min-width: 0;
    flex: 1 1 220px;
  }
  .lane-name {
    color: ${unsafeCSS(colors.textPrimary)};
    font-weight: 700;
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }
  .lane-meta {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 11px;
  }
  .lane-actions {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .pill {
    display: inline-block;
    padding: 2px 7px;
    border-radius: 999px;
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    border: 1px solid ${unsafeCSS(colors.textMuted)}44;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .pill.restore {
    color: ${unsafeCSS(colors.statusWarn)};
    border-color: ${unsafeCSS(colors.statusWarn)}66;
    background: ${unsafeCSS(colors.statusWarn)}18;
  }
  .pill.ci {
    color: ${unsafeCSS(colors.accent)};
    border-color: ${unsafeCSS(colors.accent)}66;
    background: ${unsafeCSS(colors.accent)}18;
  }
  .pill.decision {
    color: ${unsafeCSS(colors.statusWarn)};
    border-color: ${unsafeCSS(colors.statusWarn)}66;
    background: ${unsafeCSS(colors.statusWarn)}14;
  }
  button.action-btn {
    border: 1px solid ${unsafeCSS(colors.textMuted)}44;
    border-radius: ${unsafeCSS(radii.sm)};
    background: transparent;
    color: ${unsafeCSS(colors.textPrimary)};
    padding: 4px 9px;
    font: inherit;
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
  }
  button.action-btn:hover {
    border-color: ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.accent)};
  }
  button.action-btn.primary {
    border-color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.accent)}20;
    color: ${unsafeCSS(colors.accent)};
  }
  button.action-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .notice-ok {
    color: ${unsafeCSS(colors.statusOk)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .notice-err {
    color: ${unsafeCSS(colors.statusFail)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .empty-note {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
`;
