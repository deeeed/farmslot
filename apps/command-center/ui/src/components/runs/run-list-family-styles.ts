// run-list-family-styles.ts — the family header and summary rows of the run list.
import { css, unsafeCSS } from 'lit';

import { colors, radii, spacing } from '../../styles/theme-tokens.js';

export const runListFamilyStyles = css`
  .family-header {
    display: flex;
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
    flex-wrap: wrap;
    margin-bottom: 6px;
    padding: 6px 10px;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgCard)};
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    font-size: 11px;
    color: ${unsafeCSS(colors.textMuted)};
  }
  /* The header stays in the visible width while the 1100px table scrolls under it. */
  .work-inventory-scroll {
    container-type: inline-size;
  }
  .family-header-cell {
    position: sticky;
    left: 10px;
    max-width: calc(100cqw - 22px);
    overflow-wrap: anywhere;
  }
  .family-title {
    color: ${unsafeCSS(colors.textPrimary)};
    font-weight: 700;
  }
  .family-link {
    color: ${unsafeCSS(colors.accent)};
    text-decoration: none;
    cursor: pointer;
  }
  .family-link:hover {
    text-decoration: underline;
  }
  .family-summary-row {
    padding: 0 10px 6px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .family-summary-text {
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: 12px;
    line-height: 1.35;
  }
  .family-summary-links {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
    font-size: 11px;
    color: ${unsafeCSS(colors.textMuted)};
  }
`;
