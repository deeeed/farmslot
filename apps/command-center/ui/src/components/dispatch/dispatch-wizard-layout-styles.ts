import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

export const dispatchWizardLayoutStyles = css`
  /* ── Header bar with right-aligned actions ── */
  .header {
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.md)};
  }

  .header-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    position: relative;
  }

  .header-btn {
    padding: 5px 11px;
    border-radius: ${unsafeCSS(radii.sm)};
    border: 1px solid #2a2a44;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textSecondary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    transition:
      border-color 0.12s,
      background 0.12s,
      color 0.12s;
    white-space: nowrap;
  }

  .header-btn:hover {
    border-color: ${unsafeCSS(colors.accent)}66;
    color: ${unsafeCSS(colors.textPrimary)};
  }

  .header-btn.active {
    border-color: ${unsafeCSS(colors.statusWarn)}88;
    background: ${unsafeCSS(colors.statusWarn)}1a;
    color: ${unsafeCSS(colors.statusWarn)};
    font-weight: 600;
  }

  /* ── Compact header help popover ── */
  .dispatch-guide--popover {
    position: relative;
    max-width: none;
  }

  .dispatch-guide--popover summary {
    list-style: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    border-radius: 50%;
    border: 1px solid #2a2a44;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: 12px;
    font-weight: 700;
    user-select: none;
  }

  .dispatch-guide--popover summary::-webkit-details-marker {
    display: none;
  }

  .dispatch-guide--popover summary:hover,
  .dispatch-guide--popover[open] summary {
    border-color: ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.accent)};
  }

  .dispatch-guide--popover dl {
    position: absolute;
    right: 0;
    top: calc(100% + 8px);
    z-index: 30;
    width: min(420px, calc(100vw - 32px));
    max-height: min(60vh, 440px);
    margin: 0;
    box-shadow: 0 12px 36px rgba(0, 0, 0, 0.5);
  }

  /* ── Full-width responsive 2-column grid ── */
  .body {
    width: 100%;
    max-width: none;
    box-sizing: border-box;
    padding: 20px 24px 28px;
  }

  .dispatch-layout {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 20px;
    width: 100%;
    align-items: start;
  }

  @media (min-width: 1100px) {
    .dispatch-layout {
      grid-template-columns: minmax(0, 1.45fr) minmax(320px, 1fr);
      gap: 24px;
    }
  }

  .dispatch-main,
  .dispatch-rail {
    display: flex;
    flex-direction: column;
    gap: 16px;
    min-width: 0;
  }

  /* ── Step cards & right-rail cards ── */
  .dispatch-card,
  .rail-card {
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 16px;
    border: 1px solid #1e1e36;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgSurface)};
    min-width: 0;
  }

  .dispatch-card-head,
  .rail-card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }

  .rail-card-title {
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: ${unsafeCSS(colors.textSecondary)};
  }

  .rail-meta-pill {
    font-size: 10px;
    padding: 2px 7px;
    border-radius: 999px;
    border: 1px solid #2a2a44;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textSecondary)};
    white-space: nowrap;
  }

  .rail-meta-pill.ok {
    border-color: ${unsafeCSS(colors.statusOk)}55;
    color: ${unsafeCSS(colors.statusOk)};
    background: ${unsafeCSS(colors.statusOk)}12;
  }

  .rail-summary-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    padding: 8px 10px;
    border: 1px solid #262640;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgCard)};
    font-size: 11px;
    color: ${unsafeCSS(colors.textSecondary)};
  }

  .rail-summary-slot {
    color: ${unsafeCSS(colors.textPrimary)};
    font-weight: 600;
  }

  .rail-empty {
    padding: 14px 12px;
    border: 1px dashed #2a2a44;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 11px;
    line-height: 1.5;
  }

  /* ── Project selector with inline filter ── */
  .project-section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: ${unsafeCSS(spacing.sm)};
    flex-wrap: wrap;
  }

  .project-section-head .section-label {
    margin-bottom: 0;
  }

  .project-filter-input {
    width: 190px;
    max-width: 100%;
    padding: 4px 8px;
    border-radius: ${unsafeCSS(radii.sm)};
    border: 1px solid #2a2a44;
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 11px;
    outline: none;
  }

  .project-filter-input:focus {
    border-color: ${unsafeCSS(colors.accent)};
  }

  .pill-row--compact {
    gap: 5px;
  }

  .pill--compact {
    padding: 4px 9px;
    font-size: 11px;
  }

  .project-filter-empty {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 11px;
    color: ${unsafeCSS(colors.textMuted)};
  }

  /* ── Execution profile summary card & progressive disclosure ── */
  .execution-profile-card {
    padding: 16px;
    border: 1px solid #1e1e36;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgSurface)};
    gap: 12px;
  }

  .execution-summary-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    padding-bottom: 10px;
    border-bottom: 1px solid #1e1e36;
  }

  .execution-summary-text {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: ${unsafeCSS(colors.textPrimary)};
    min-width: 0;
  }

  .execution-summary-label {
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: ${unsafeCSS(colors.textMuted)};
    margin-right: 2px;
  }

  .execution-summary-chip {
    font-size: 11px;
    padding: 2px 7px;
    border-radius: 999px;
    border: 1px solid #2a2a44;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textSecondary)};
  }

  .execution-summary-chip--accent {
    border-color: ${unsafeCSS(colors.accent)}55;
    color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.accent)}12;
  }

  .advanced-toggle-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: ${unsafeCSS(radii.sm)};
    border: 1px solid #2a2a44;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.accent)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
  }

  .advanced-toggle-btn:hover {
    border-color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.accent)}14;
  }

  .advanced-custom-badge {
    font-size: 9px;
    padding: 1px 5px;
    border-radius: 999px;
    background: ${unsafeCSS(colors.accent)}22;
    color: ${unsafeCSS(colors.accent)};
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }

  .execution-interface-row {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .execution-interface-head {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .execution-interface-head .section-label {
    margin-bottom: 0;
  }

  .interface-client-hint {
    font-size: 10px;
    color: ${unsafeCSS(colors.textMuted)};
  }

  .interface-fallback-note {
    margin: 0;
    font-size: 11px;
    color: ${unsafeCSS(colors.statusWarn)};
    line-height: 1.4;
  }

  .dispatch-advanced-drawer {
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding-top: 12px;
    border-top: 1px dashed #2a2a44;
  }

  /* ── Active comparison banner ── */
  .comparison-active-banner {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px 14px;
    border: 1px solid ${unsafeCSS(colors.statusWarn)}77;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.statusWarn)}12;
  }

  .comparison-active-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }

  .comparison-active-title {
    font-size: 12px;
    font-weight: 700;
    color: ${unsafeCSS(colors.statusWarn)};
  }

  .comparison-active-copy {
    font-size: 11px;
    color: ${unsafeCSS(colors.textSecondary)};
    margin-top: 2px;
    line-height: 1.45;
  }

  .comparison-active-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .comparison-variant-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .comparison-variant-input {
    width: 100%;
    max-width: 340px;
    background: ${unsafeCSS(colors.bgInput)};
    border: 1px solid #2a2a44;
    border-radius: 4px;
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 12px;
    padding: 6px 10px;
    outline: none;
    box-sizing: border-box;
  }

  .comparison-variant-input.collision {
    border-color: ${unsafeCSS(colors.statusWarn)};
  }

  .comparison-variant-input:focus {
    border-color: ${unsafeCSS(colors.accent)};
  }

  /* ── Prominent sticky action footer ── */
  .actions--sticky {
    position: sticky;
    bottom: 0;
    z-index: 5;
    padding: 12px 16px;
    border: 1px solid #1e1e36;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgSurface)};
    box-shadow: 0 -4px 16px rgba(0, 0, 0, 0.28);
    flex-wrap: wrap;
  }
`;
