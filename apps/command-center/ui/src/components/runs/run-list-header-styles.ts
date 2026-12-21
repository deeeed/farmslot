// run-list-header-styles.ts — the run list's own box and its title row.
import { css, unsafeCSS } from 'lit';

import { colors, fonts, spacing } from '../../styles/theme-tokens.js';

export const runListHeaderStyles = css`
  :host {
    display: block;
    height: 100%;
    overflow: auto;
    /* The document reset (* { padding: 0 }) beats a plain :host rule, leaving the controls cut off
       against the window's edge. */
    padding: ${unsafeCSS(spacing.lg)} !important;
    font-family: ${unsafeCSS(fonts.mono)};
  }
  @media (max-width: 720px) {
    :host {
      padding: ${unsafeCSS(spacing.sm)} !important;
    }
  }
  .header {
    display: flex;
    flex-wrap: wrap;
    gap: ${unsafeCSS(spacing.sm)};
    align-items: center;
    justify-content: space-between;
    margin-bottom: ${unsafeCSS(spacing.md)};
  }
  h2 {
    margin: 0;
    font-size: ${unsafeCSS(fonts.sizeLg)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .count {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }
  a.count:hover {
    color: ${unsafeCSS(colors.textPrimary)};
  }
  a.count:focus-visible {
    outline: 1.5px solid ${unsafeCSS(colors.accent)};
    outline-offset: 1px;
  }
`;
