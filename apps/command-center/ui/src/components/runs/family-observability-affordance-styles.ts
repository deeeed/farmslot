import { css, unsafeCSS } from 'lit';

import { colors } from '../../styles/theme-tokens.js';
import { evalRunBadgeStyles } from '../shared/eval-run-badge.js';

/** Hover and keyboard focus feedback for the family page's run cards and session links. */
export const familyRowAffordanceStyles = css`
  ${evalRunBadgeStyles}
  /* An overlay, so the selected tint and terminal-status gradient stay readable. */
  .run-item:hover,
  .comparison-card:hover {
    box-shadow: inset 0 0 0 100vmax ${unsafeCSS(colors.textPrimary)}0d;
  }
  .run-item:focus-visible,
  .comparison-card:focus-visible,
  .token-session-link:focus-visible {
    outline: 1.5px solid ${unsafeCSS(colors.accent)};
    outline-offset: -1px;
  }
  .token-session-link:hover {
    text-decoration: underline;
  }
`;
