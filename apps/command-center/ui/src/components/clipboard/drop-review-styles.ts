import { css, unsafeCSS } from 'lit';

import { colors, radii } from '../../styles/theme-tokens.js';

/** The static copy over the live preview, the offscreen checker, and the layout drawer. */
export const dropReviewStyles = css`
  .dn-review {
    position: absolute;
    inset: 0;
    z-index: 1;
    display: flex;
    flex-direction: column;
    background: ${unsafeCSS(colors.bgBase)};
  }
  .dn-review-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 10px;
    padding: 5px 12px;
    border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: 12px;
  }
  .dn-review-bar strong {
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .dn-review-view {
    flex: 1;
    display: flex;
    min-height: 0;
    overflow: auto;
  }
  .dn-review-view > .frame[data-held] {
    flex: 0 0 auto;
    margin: 0 auto;
  }
  /* One pixel stays on screen: a frame fully outside the viewport stops laying out. */
  .dn-checker {
    position: absolute;
    left: 0;
    bottom: 0;
    width: 1px;
    height: 1px;
    overflow: hidden;
    opacity: 0;
    pointer-events: none;
  }
  .dn-checker > iframe {
    border: 0;
  }
  .dn-layout {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .dn-findings {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .dn-findings-width {
    margin-top: 2px;
    color: ${unsafeCSS(colors.textMuted)};
  }
  .dn-finding {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding: 5px 8px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgCard)};
  }
  .dn-finding > label {
    flex: 1 1 200px;
    display: flex;
    gap: 8px;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .dn-finding[data-status='resolved'] {
    border-color: ${unsafeCSS(colors.statusOk)};
  }
  .dn-finding .btn {
    padding: 2px 6px;
  }
  .dn-evidence {
    display: block;
    color: ${unsafeCSS(colors.textMuted)};
  }
`;
