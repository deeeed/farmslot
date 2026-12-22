import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii } from '../../styles/theme-tokens.js';

const accentSoft = unsafeCSS(`color-mix(in srgb, ${colors.accent} 18%, ${colors.bgSurface})`);

/** Buttons, pills and keys shared by the front-door panels, each of which has its own shadow root. */
export const frontDoorStyles = css`
  :host {
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    line-height: 1.45;
  }
  *,
  *::before,
  *::after {
    box-sizing: border-box;
  }
  :focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accent)};
    outline-offset: 1px;
  }
  button {
    font: inherit;
    color: inherit;
    cursor: pointer;
  }
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 4px 10px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textPrimary)};
    text-decoration: none;
    white-space: nowrap;
  }
  .btn:hover:not(:disabled) {
    border-color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .btn.primary {
    border-color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.accent)};
    color: #fff;
  }
  .btn.primary:hover:not(:disabled) {
    filter: brightness(1.12);
  }
  .btn.danger {
    border-color: ${unsafeCSS(colors.statusFail)};
    color: ${unsafeCSS(colors.statusFail)};
  }
  .btn.quiet {
    border-color: transparent;
    background: transparent;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .btn.quiet:hover:not(:disabled) {
    color: ${unsafeCSS(colors.textPrimary)};
    background: ${unsafeCSS(colors.bgCard)};
  }
  .tag {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 1px 7px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: 999px;
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    white-space: nowrap;
  }
  .tag.accent {
    border-color: ${unsafeCSS(colors.accent)};
    background: ${accentSoft};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .tag.warn {
    border-color: ${unsafeCSS(colors.statusWarn)};
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .tag.ok {
    border-color: ${unsafeCSS(colors.statusOk)};
    color: ${unsafeCSS(colors.statusOk)};
  }
  .muted {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .error {
    color: ${unsafeCSS(colors.statusFail)};
    overflow-wrap: anywhere;
  }
  .notice {
    color: ${unsafeCSS(colors.statusOk)};
    overflow-wrap: anywhere;
  }
  a {
    color: ${unsafeCSS(colors.accent)};
  }
  a:hover {
    text-decoration: underline;
  }
  a.btn {
    color: ${unsafeCSS(colors.textPrimary)};
  }
  kbd {
    padding: 0 4px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.sm)};
    color: ${unsafeCSS(colors.textMuted)};
    font: inherit;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    white-space: nowrap;
  }
  .dot {
    flex: none;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: ${unsafeCSS(colors.statusUnknown)};
  }
  .dot.ok {
    background: ${unsafeCSS(colors.statusOk)};
  }
  .dot.warn {
    background: ${unsafeCSS(colors.statusWarn)};
  }
  .dot.fail {
    background: ${unsafeCSS(colors.statusFail)};
  }
`;

/** A panel hung under its top-bar button: beside it on a desktop, the full width on a phone. */
export const popoverStyles = css`
  .popover {
    position: absolute;
    top: calc(100% + 8px);
    right: 0;
    z-index: 60;
    display: flex;
    flex-direction: column;
    gap: 10px;
    width: min(460px, calc(100vw - 24px));
    max-height: calc(100vh - 70px);
    overflow-y: auto;
    padding: 12px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.lg)};
    background: ${unsafeCSS(colors.bgSurface)};
    box-shadow: 0 16px 40px rgba(0, 0, 0, 0.55);
    white-space: normal;
  }
  .popover-head {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  h2,
  h3 {
    margin: 0;
    font-size: ${unsafeCSS(fonts.sizeMd)};
  }
  h3 {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }
  .grow {
    flex: 1;
    min-width: 0;
  }
  @media (max-width: 720px) {
    .popover {
      position: fixed;
      top: 48px;
      right: 8px;
      left: 8px;
      width: auto;
    }
  }
`;
