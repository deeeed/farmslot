import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

export const subscriptionsStyles = css`
  :host {
    --qm-track: ${unsafeCSS(colors.bgControl)};
    --qm-ink: ${unsafeCSS(colors.textPrimary)};
    --qm-muted: ${unsafeCSS(colors.textSecondary)};
    display: block;
    box-sizing: border-box;
    padding: ${unsafeCSS(spacing.lg)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }
  * {
    box-sizing: border-box;
  }
  h2,
  h3,
  p {
    margin: 0;
  }
  h2 {
    font-size: ${unsafeCSS(fonts.sizeLg)};
  }
  h3 {
    font-size: ${unsafeCSS(fonts.sizeMd)};
    text-transform: capitalize;
  }
  .head,
  .controls,
  .group-head,
  .chips,
  .title {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 10px;
  }
  .head {
    justify-content: space-between;
  }
  .controls {
    margin: 12px 0 16px;
    gap: 8px 20px;
  }
  .muted {
    color: ${unsafeCSS(colors.textSecondary)};
  }
  button {
    min-height: 28px;
    padding: 4px 10px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.textPrimary)};
    font: inherit;
    cursor: pointer;
  }
  button[aria-pressed='true'] {
    border-color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  button:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accent)};
    outline-offset: 1px;
  }
  .group {
    margin-bottom: 20px;
  }
  .group-head {
    margin-bottom: 8px;
  }
  .account {
    margin-bottom: 8px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: 8px;
    background: ${unsafeCSS(colors.bgCard)};
  }
  .row {
    display: grid;
    grid-template-columns: minmax(200px, 1fr) minmax(260px, 2fr);
    gap: 10px 20px;
    padding: 12px;
  }
  .who,
  .pools,
  .pool {
    display: grid;
    align-content: start;
    gap: 6px;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .pools {
    grid-template-columns: repeat(auto-fit, minmax(min(220px, 100%), 1fr));
    gap: 10px 20px;
  }
  .badge {
    padding: 0 6px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.sm)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 600;
  }
  .badge.ok {
    border-color: rgba(34, 197, 94, 0.45);
    color: #4ade80;
  }
  .badge.warn {
    border-color: rgba(245, 158, 11, 0.5);
    background: rgba(245, 158, 11, 0.18);
    color: #fde047;
  }
  .badge.fail {
    border-color: rgba(239, 68, 68, 0.5);
    background: rgba(239, 68, 68, 0.2);
    color: #ff9b9b;
  }
  .detail {
    display: grid;
    grid-template-columns: minmax(200px, 1fr) minmax(260px, 2fr);
    gap: 14px 20px;
    padding: 12px;
    border-top: 1px solid ${unsafeCSS(colors.bgCardHover)};
  }
  dl {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 4px 12px;
    margin: 6px 0;
  }
  dd {
    margin: 0;
    font-weight: 600;
  }
  .seat {
    display: grid;
    gap: 6px;
    padding: 8px 0;
    border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
    overflow-wrap: anywhere;
  }
  .seat:last-child {
    border-bottom: none;
  }
  .error {
    padding: 10px;
    border: 1px solid rgba(239, 68, 68, 0.5);
    border-radius: ${unsafeCSS(radii.sm)};
    color: #ff9b9b;
  }
  @media (max-width: 720px) {
    .row,
    .detail {
      grid-template-columns: minmax(0, 1fr);
    }
    button {
      min-height: 36px;
    }
  }
`;
