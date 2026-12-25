import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

export const machineSetupModalStyles = css`
  .setup-backdrop {
    position: fixed;
    inset: 0;
    z-index: 1100;
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding: 8vh 12px 24px;
    background: rgba(0, 0, 0, 0.55);
    font-family: ${unsafeCSS(fonts.mono)};
  }
  .setup-modal {
    width: min(540px, 100%);
    max-width: 100%;
    max-height: min(78vh, 640px);
    overflow-y: auto;
    overflow-x: hidden;
    border-radius: ${unsafeCSS(radii.lg)};
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgSurface)};
    box-shadow: 0 18px 48px rgba(0, 0, 0, 0.45);
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .setup-modal:focus {
    outline: none;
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
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .setup-title {
    margin: 4px 0 0;
    font-size: 14px;
    font-weight: 600;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .setup-close {
    border: 1px solid ${unsafeCSS(colors.borderControl)};
    border-radius: 4px;
    background: transparent;
    color: ${unsafeCSS(colors.textSecondary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 11px;
    padding: 3px 8px;
    cursor: pointer;
    flex-shrink: 0;
  }
  .setup-close:hover:not(:disabled) {
    color: ${unsafeCSS(colors.textPrimary)};
    border-color: ${unsafeCSS(colors.accentHover)};
  }
  .setup-close:disabled {
    opacity: 0.45;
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
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .setup-row {
    display: grid;
    grid-template-columns: 76px minmax(0, 1fr) auto;
    gap: 6px 8px;
    align-items: start;
    padding: 8px 8px;
    border-radius: ${unsafeCSS(radii.sm)};
  }
  .setup-row:hover {
    background: ${unsafeCSS(colors.bgCard)};
  }
  @media (max-width: 480px) {
    .setup-row {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  .setup-runner {
    font-weight: 600;
    font-size: 11px;
    color: ${unsafeCSS(colors.textAccent)};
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
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
    flex-shrink: 0;
    font-size: 10px;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .setup-windows {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 10px;
    margin-top: 5px;
    font-size: 10px;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .setup-seat-block {
    margin-top: 5px;
    padding-top: 4px;
    border-top: 1px dashed ${unsafeCSS(colors.bgCardHover)};
  }
  .setup-seat-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 6px;
    font-size: 10px;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .setup-win {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
  }
  .setup-bar {
    display: inline-block;
    width: 56px;
    height: 6px;
    border-radius: 3px;
    background: ${unsafeCSS(colors.bgControl)};
    overflow: hidden;
    flex-shrink: 0;
  }
  .setup-bar-fill {
    display: block;
    height: 100%;
  }
  .setup-reset {
    color: ${unsafeCSS(colors.textMuted)};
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
    background: rgba(34, 197, 94, 0.16);
    color: #4ade80;
    border-color: rgba(34, 197, 94, 0.4);
  }
  .setup-badge.ambient {
    background: rgba(148, 163, 184, 0.14);
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .setup-badge.off {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .setup-badge.warn {
    background: rgba(245, 158, 11, 0.18);
    color: #fde047;
    border-color: rgba(245, 158, 11, 0.45);
  }
  .setup-badge.fail {
    background: rgba(239, 68, 68, 0.2);
    color: #ff9b9b;
    border-color: rgba(239, 68, 68, 0.45);
  }
  .setup-fleet-section {
    margin-top: 8px;
    padding-top: 8px;
    border-top: 1px solid ${unsafeCSS(colors.bgCard)};
  }
  .setup-fleet-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 8px;
    padding: 6px 8px;
    border-radius: ${unsafeCSS(radii.sm)};
    font-size: 10px;
    color: ${unsafeCSS(colors.textPrimary)};
    overflow-wrap: anywhere;
  }
  .setup-fleet-row:hover {
    background: ${unsafeCSS(colors.bgCard)};
  }
  .setup-fleet-machines {
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .setup-foot {
    padding: 0 16px 14px;
    font-size: 10px;
    color: ${unsafeCSS(colors.textSecondary)};
    line-height: 1.4;
  }
  .setup-empty {
    display: flex;
    flex-direction: column;
    gap: 8px;
    align-items: flex-start;
    font-size: 11px;
    color: ${unsafeCSS(colors.textSecondary)};
    line-height: 1.4;
    padding: 4px 0 8px;
  }
  .setup-empty-error {
    color: ${unsafeCSS(colors.textDanger)};
  }
  .setup-age {
    margin-left: 8px;
  }
  .setup-foot button {
    margin-left: 8px;
  }
  .setup-loading {
    margin-left: 8px;
    font-size: 10px;
    font-weight: 400;
    letter-spacing: 0.4px;
    color: ${unsafeCSS(colors.textSecondary)};
    animation: setup-loading-pulse 1.2s ease-in-out infinite;
  }
  @keyframes setup-loading-pulse {
    0%,
    100% {
      opacity: 1;
    }
    50% {
      opacity: 0.45;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .setup-loading {
      animation: none;
    }
  }
  .setup-foot a {
    color: ${unsafeCSS(colors.textAccent)};
    text-decoration: none;
  }
  .setup-foot a:hover {
    text-decoration: underline;
  }
`;
