import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

export const machineGroupSetupStyles = css`
  /* Quiet header control — detail lives in a modal, not on the fleet chrome. */
  .setup-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    margin-left: ${unsafeCSS(spacing.sm)};
    padding: 2px 8px;
    border-radius: 4px;
    border: 1px solid transparent;
    background: transparent;
    color: ${unsafeCSS(colors.textMuted)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.3px;
    cursor: pointer;
    line-height: 1.4;
    flex-shrink: 0;
  }
  .setup-btn:hover,
  .setup-btn.open {
    border-color: ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .setup-btn .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: ${unsafeCSS(colors.statusOk)};
    flex-shrink: 0;
  }
  .setup-btn .dot.warn {
    background: ${unsafeCSS(colors.statusWarn)};
  }
  .setup-btn .dot.muted {
    background: ${unsafeCSS(colors.textMuted)};
  }
  .setup-backdrop {
    position: fixed;
    inset: 0;
    z-index: 1100;
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding: 12vh 16px 24px;
    background: rgba(0, 0, 0, 0.5);
    font-family: ${unsafeCSS(fonts.mono)};
  }
  .setup-modal {
    width: min(420px, 100%);
    max-height: min(70vh, 560px);
    overflow: auto;
    border-radius: ${unsafeCSS(radii.lg)};
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgSurface)};
    box-shadow: 0 18px 48px rgba(0, 0, 0, 0.4);
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .setup-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.md)};
    padding: 14px 16px 10px;
    border-bottom: 1px solid ${unsafeCSS(colors.bgCard)};
  }
  .setup-kicker {
    font-size: 9px;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: ${unsafeCSS(colors.textMuted)};
  }
  .setup-title {
    margin: 4px 0 0;
    font-size: 14px;
    font-weight: 600;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .setup-close {
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: 4px;
    background: transparent;
    color: ${unsafeCSS(colors.textMuted)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 11px;
    padding: 3px 8px;
    cursor: pointer;
    flex-shrink: 0;
  }
  .setup-close:hover:not(:disabled) {
    color: ${unsafeCSS(colors.textPrimary)};
    border-color: ${unsafeCSS(colors.accent)};
  }
  .setup-close:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
  .setup-body {
    padding: 8px 10px 12px;
  }
  .setup-section-label {
    padding: 6px 6px 4px;
    font-size: 9px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: ${unsafeCSS(colors.textMuted)};
  }
  .setup-row {
    display: grid;
    grid-template-columns: 64px 1fr auto;
    gap: 8px;
    align-items: center;
    padding: 8px 8px;
    border-radius: ${unsafeCSS(radii.sm)};
  }
  .setup-row:hover {
    background: ${unsafeCSS(colors.bgCard)};
  }
  .setup-runner {
    font-weight: 600;
    font-size: 11px;
    color: ${unsafeCSS(colors.accent)};
  }
  .setup-identity {
    min-width: 0;
    font-size: 11px;
    color: ${unsafeCSS(colors.textPrimary)};
    overflow-wrap: anywhere;
  }
  .setup-identity.muted {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .setup-meta {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
    font-size: 10px;
    color: ${unsafeCSS(colors.textSecondary)};
    white-space: nowrap;
  }
  .setup-badge {
    display: inline-block;
    padding: 0 5px;
    border-radius: 3px;
    font-size: 9px;
    font-weight: 600;
    border: 1px solid transparent;
  }
  .setup-badge.bind {
    background: rgba(34, 197, 94, 0.12);
    color: #16a34a;
    border-color: rgba(34, 197, 94, 0.35);
  }
  .setup-badge.ambient {
    background: rgba(148, 163, 184, 0.12);
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .setup-badge.off {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .setup-badge.warn {
    background: rgba(245, 158, 11, 0.12);
    color: #f59e0b;
    border-color: rgba(245, 158, 11, 0.35);
  }
  .setup-foot {
    padding: 0 16px 14px;
    font-size: 10px;
    color: ${unsafeCSS(colors.textMuted)};
    line-height: 1.35;
  }
  .setup-empty {
    display: flex;
    flex-direction: column;
    gap: 8px;
    align-items: flex-start;
    font-size: 11px;
    color: ${unsafeCSS(colors.textMuted)};
    line-height: 1.4;
    padding: 4px 0 8px;
  }
  .setup-empty-error {
    color: ${unsafeCSS(colors.statusFail)};
  }
  .setup-age {
    margin-left: 8px;
    opacity: 0.8;
  }
  .setup-foot button {
    margin-left: 8px;
  }
  .setup-loading {
    margin-left: 8px;
    font-size: 10px;
    font-weight: 400;
    letter-spacing: 0.4px;
    color: ${unsafeCSS(colors.textMuted)};
    animation: setup-loading-pulse 1.2s ease-in-out infinite;
  }
  @keyframes setup-loading-pulse {
    0%,
    100% {
      opacity: 1;
    }
    50% {
      opacity: 0.4;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .setup-age {
      margin-left: 8px;
      opacity: 0.8;
    }
    .setup-foot button {
      margin-left: 8px;
    }
    .setup-loading {
      animation: none;
    }
  }
  .setup-foot a {
    color: ${unsafeCSS(colors.accent)};
    text-decoration: none;
  }
  .setup-foot a:hover {
    text-decoration: underline;
  }
`;
