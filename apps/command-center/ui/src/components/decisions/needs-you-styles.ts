import { css, unsafeCSS } from 'lit';

import { colors, fonts } from '../../styles/theme-tokens.js';

const WARN = unsafeCSS(colors.statusWarn);
const ACCENT = unsafeCSS(colors.accent);
const CARD = unsafeCSS(colors.bgCard);
const HOVER = unsafeCSS(colors.bgCardHover);
const TEXT = unsafeCSS(colors.textPrimary);
const SECONDARY = unsafeCSS(colors.textSecondary);
const MONO = unsafeCSS(fonts.mono);

export const needsYouStyles = css`
  .inbox-header {
    flex-wrap: wrap;
    row-gap: 8px;
  }
  /* The floating Co-Pilot button covers the corner; the last row scrolls clear of it. */
  .inbox-body {
    overflow-x: hidden;
    padding-bottom: 72px;
  }
  .ny-summary {
    font-family: ${MONO};
    font-size: 12px;
    color: ${SECONDARY};
  }
  .ny-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    flex-basis: 100%;
  }
  .ny-chip,
  .ny-bucket-link {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: 32px;
    padding: 4px 10px;
    border-radius: 999px;
    border: 1px solid #2a2a44;
    background: ${CARD};
    color: ${SECONDARY};
    font-family: ${MONO};
    font-size: 12px;
    cursor: pointer;
  }
  .ny-chip:hover,
  .ny-bucket-link:hover {
    background: ${HOVER};
    color: ${TEXT};
  }
  .ny-chip[aria-pressed='true'] {
    border-color: ${ACCENT};
    background: ${ACCENT}22;
    color: ${TEXT};
  }
  .ny-chip-count {
    font-weight: 700;
  }
  .ny-section {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .ny-section-title {
    margin: 0;
    font-size: 13px;
    font-weight: 700;
    color: ${TEXT};
  }
  .ny-section-title--urgent {
    color: ${WARN};
  }
  .ny-bucket-link {
    align-self: flex-start;
    flex-shrink: 0;
  }
  .ny-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px 12px;
    padding: 10px 12px;
    border-radius: 6px;
    border: 1px solid ${WARN}44;
    background: ${CARD};
  }
  .ny-row-info {
    flex: 1 1 200px;
    min-width: 0;
  }
  .ny-row-title {
    font-size: 13px;
    font-weight: 600;
    color: ${TEXT};
    overflow-wrap: anywhere;
  }
  .ny-row-detail {
    margin-top: 2px;
    font-size: 12px;
    color: ${SECONDARY};
    overflow-wrap: anywhere;
  }
  .ny-badges {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 6px;
    margin-top: 6px;
    font-family: ${MONO};
    font-size: 11px;
    color: ${SECONDARY};
  }
  .ny-badge {
    max-width: 100%;
    padding: 1px 6px;
    border-radius: 3px;
    background: #ffffff0d;
    overflow-wrap: anywhere;
  }
  .ny-badge--age {
    background: ${WARN}22;
    color: ${WARN};
    font-weight: 700;
  }
  .ny-open {
    display: inline-flex;
    align-items: center;
    min-height: 32px;
    padding: 0 12px;
    border-radius: 4px;
    border: 1px solid ${ACCENT}66;
    background: ${ACCENT}14;
    color: ${ACCENT};
    font-family: ${MONO};
    font-size: 12px;
    text-decoration: none;
    white-space: nowrap;
  }
  .ny-open:hover {
    background: ${ACCENT}2e;
    color: ${TEXT};
  }
  .ny-chip:focus-visible,
  .ny-bucket-link:focus-visible,
  .ny-open:focus-visible,
  [data-needs-you-key]:focus-visible,
  [data-needs-you-key][data-active] {
    outline: 2px solid ${ACCENT};
    outline-offset: -1px;
  }
  .decision-top {
    flex-wrap: wrap;
  }
  .decision-title,
  .decision-desc {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  @media (max-width: 720px) {
    .inbox-body {
      padding: 8px 8px 72px;
    }
    .decision-btn {
      min-height: 32px;
    }
  }
`;
