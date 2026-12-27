import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, shadows, spacing } from '../../../styles/theme-tokens.js';

export const nativeInteractiveCardBaseStyles = css`
  :host {
    display: block;
    margin: ${unsafeCSS(spacing.md)} 0;
    font-family: ${unsafeCSS(fonts.mono)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  * {
    box-sizing: border-box;
  }
  .card {
    background: ${unsafeCSS(colors.bgSurface)};
    border: 1px solid #323254;
    border-radius: ${unsafeCSS(radii.lg)};
    padding: 14px 16px;
    box-shadow: ${unsafeCSS(shadows.card)};
    display: grid;
    gap: 12px;
  }
  .card--compact {
    padding: 10px 14px;
    border-color: rgba(99, 102, 241, 0.42);
    background: rgba(99, 102, 241, 0.08);
    gap: 6px;
  }
  .card--queued {
    border-color: rgba(245, 158, 11, 0.46);
    background: rgba(245, 158, 11, 0.08);
  }
  .card--dispatched {
    border-color: rgba(0, 255, 136, 0.36);
    background: rgba(0, 255, 136, 0.06);
  }
  .card--muted {
    border-color: #2a2a44;
    background: rgba(18, 18, 30, 0.55);
    opacity: 0.84;
  }
  .card--confirm-info {
    border-left: 3px solid ${unsafeCSS(colors.accent)};
  }
  .card--confirm-warning {
    border-left: 3px solid ${unsafeCSS(colors.lifecycleBusy)};
  }
  .card--confirm-destructive {
    border-left: 3px solid ${unsafeCSS(colors.statusFail)};
  }
  .header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
  }
  .header-main {
    min-width: 0;
    display: grid;
    gap: 4px;
  }
  .eyebrow-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    border: 1px solid rgba(99, 102, 241, 0.45);
    background: rgba(99, 102, 241, 0.16);
    color: ${unsafeCSS(colors.accentHover)};
    white-space: nowrap;
  }
  .pill--ok {
    border-color: rgba(0, 255, 136, 0.38);
    background: rgba(0, 255, 136, 0.12);
    color: ${unsafeCSS(colors.statusOk)};
  }
  .pill--warn {
    border-color: rgba(245, 158, 11, 0.48);
    background: rgba(245, 158, 11, 0.14);
    color: ${unsafeCSS(colors.lifecycleBusy)};
  }
  .pill--fail {
    border-color: rgba(255, 68, 102, 0.48);
    background: rgba(255, 68, 102, 0.14);
    color: ${unsafeCSS(colors.statusFail)};
  }
  .pill--muted {
    border-color: #35355a;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .pill--badge {
    border-color: #35355a;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textSecondary)};
    text-transform: none;
    letter-spacing: 0;
    font-weight: 600;
  }
  .title {
    margin: 0;
    font-size: ${unsafeCSS(fonts.sizeMd)};
    font-weight: 700;
    color: ${unsafeCSS(colors.textPrimary)};
    line-height: 1.35;
  }
  .detail {
    margin: 0;
    font-size: ${unsafeCSS(fonts.sizeSm)};
    color: ${unsafeCSS(colors.textSecondary)};
    line-height: 1.45;
    white-space: pre-wrap;
  }
  .footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
    padding-top: 4px;
  }
  .actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }
  .btn {
    font: inherit;
    font-size: ${unsafeCSS(fonts.sizeSm)};
    font-weight: 600;
    padding: 7px 13px;
    border-radius: ${unsafeCSS(radii.md)};
    border: 1px solid #323252;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textPrimary)};
    cursor: pointer;
    transition:
      border-color 0.14s ease,
      background 0.14s ease;
  }
  .btn:hover:not(:disabled) {
    border-color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .btn:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accentHover)};
    outline-offset: 2px;
  }
  .btn:disabled {
    opacity: 0.48;
    cursor: not-allowed;
  }
  .btn--primary {
    background: rgba(99, 102, 241, 0.26);
    border-color: ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .btn--primary:hover:not(:disabled) {
    background: rgba(99, 102, 241, 0.38);
  }
  .btn--dispatch {
    background: rgba(0, 255, 136, 0.14);
    border-color: rgba(0, 255, 136, 0.45);
    color: ${unsafeCSS(colors.statusOk)};
  }
  .btn--dispatch:hover:not(:disabled) {
    background: rgba(0, 255, 136, 0.24);
  }
  .btn--danger {
    background: rgba(255, 68, 102, 0.16);
    border-color: rgba(255, 68, 102, 0.5);
    color: ${unsafeCSS(colors.statusFail)};
  }
  .btn--danger:hover:not(:disabled) {
    background: rgba(255, 68, 102, 0.28);
  }
  .btn--ghost {
    background: transparent;
    border-color: #2b2b46;
    color: ${unsafeCSS(colors.textSecondary)};
    font-weight: 500;
  }
  .btn--ghost:hover:not(:disabled) {
    color: ${unsafeCSS(colors.textPrimary)};
    border-color: #46466d;
    background: rgba(255, 255, 255, 0.04);
  }
  .summary-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
  }
  .summary-text {
    font-size: ${unsafeCSS(fonts.sizeSm)};
    color: ${unsafeCSS(colors.textSecondary)};
    overflow-wrap: anywhere;
  }
  .run-link {
    color: ${unsafeCSS(colors.statusOk)};
    text-decoration: underline;
    text-underline-offset: 2px;
    font-weight: 600;
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }
  .run-link:hover {
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .nav-links {
    display: grid;
    gap: 6px;
  }
  .nav-link {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 9px 12px;
    border-radius: ${unsafeCSS(radii.md)};
    border: 1px solid #2e2e4f;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textPrimary)};
    text-decoration: none;
    transition:
      border-color 0.14s ease,
      background 0.14s ease;
  }
  .nav-link:hover {
    border-color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.bgCardHover)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .nav-link:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accentHover)};
    outline-offset: 2px;
  }
  .nav-link-body {
    display: grid;
    gap: 2px;
    min-width: 0;
  }
  .nav-link-label {
    font-size: ${unsafeCSS(fonts.sizeSm)};
    font-weight: 600;
    color: ${unsafeCSS(colors.accentHover)};
  }
  .nav-link-desc {
    font-size: 11px;
    color: ${unsafeCSS(colors.textSecondary)};
    line-height: 1.35;
  }
  .nav-link-arrow {
    flex: none;
    font-size: 12px;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .muted {
    font-size: 11px;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  /* Always rendered, so the footer keeps its height when the hint clears. */
  .unanswered-hint {
    display: flex;
    flex: 1 1 140px;
    align-items: center;
    justify-content: flex-end;
    min-height: 2.6em;
    line-height: 1.3;
    text-align: right;
  }
  .error {
    font-size: 11px;
    color: ${unsafeCSS(colors.statusFail)};
  }
  .open-target-link {
    text-decoration: none;
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
`;
