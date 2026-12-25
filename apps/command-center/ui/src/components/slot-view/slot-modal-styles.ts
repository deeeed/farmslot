import { css, unsafeCSS } from 'lit';

import {
  controlConfirmDeclarations,
  controlDeclarations,
  controlDisabledDeclarations,
  controlFocusDeclarations,
  controlHoverDeclarations,
  controlPrimaryDeclarations,
} from '../../styles/control-styles.js';
import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

/** The frame, rows, buttons and sticky toolbar of the dialogs that list a slot's runs. */
export const slotModalStyles = css`
  .sm-backdrop {
    position: fixed;
    inset: 0;
    z-index: 1100;
    background: rgba(4, 4, 10, 0.78);
    backdrop-filter: blur(3px);
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding: 56px 16px 16px;
  }
  .sm-panel {
    width: min(1280px, 100%);
    max-height: calc(100vh - 80px);
    overflow: hidden;
    display: flex;
    flex-direction: column;
    background: ${unsafeCSS(colors.bgSurface)};
    border: 1px solid ${unsafeCSS(colors.borderControl)};
    border-radius: ${unsafeCSS(radii.lg)};
    box-shadow: 0 24px 80px rgba(0, 0, 0, 0.7);
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
  }
  .sm-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.lg)};
    padding: 10px ${unsafeCSS(spacing.xl)};
    background: ${unsafeCSS(colors.bgCard)};
    border-bottom: 1px solid ${unsafeCSS(colors.borderControl)};
  }
  .sm-title {
    font-size: ${unsafeCSS(fonts.sizeMd)};
    font-weight: 700;
  }
  .sm-subtitle {
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    margin-top: 3px;
    line-height: 1.4;
  }
  .sm-btn {
    ${unsafeCSS(controlDeclarations)}
    border-radius: ${unsafeCSS(radii.sm)};
    font: 600 ${unsafeCSS(fonts.sizeSm)} ${unsafeCSS(fonts.mono)};
    padding: 5px 11px;
    cursor: pointer;
    text-decoration: none;
    white-space: nowrap;
    transition:
      background 0.12s,
      border-color 0.12s;
  }
  .sm-btn.primary {
    ${unsafeCSS(controlPrimaryDeclarations)}
  }
  .sm-btn:hover:not(:disabled) {
    ${unsafeCSS(controlHoverDeclarations)}
  }
  .sm-btn.primary:hover:not(:disabled) {
    background: ${unsafeCSS(colors.accentDim)};
    border-color: #fff;
  }
  .sm-btn.confirm,
  .sm-btn.confirm:hover:not(:disabled) {
    ${unsafeCSS(controlConfirmDeclarations)}
  }
  .sm-btn:disabled {
    ${unsafeCSS(controlDisabledDeclarations)}
  }
  :is(.sm-btn, .sm-field, .sm-clear, .sm-row-main):focus-visible {
    ${unsafeCSS(controlFocusDeclarations)}
  }
  /* No padding above: the toolbar has to reach the top edge when it sticks. */
  .sm-body {
    position: relative;
    overflow-y: auto;
    padding: 0 ${unsafeCSS(spacing.xl)} ${unsafeCSS(spacing.xl)};
  }
  .sm-body > :first-child {
    margin-top: ${unsafeCSS(spacing.lg)};
  }
  .sm-note {
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    margin-bottom: ${unsafeCSS(spacing.md)};
    line-height: 1.5;
  }
  .sm-state {
    border: 1px solid ${unsafeCSS(colors.borderControl)};
    border-radius: ${unsafeCSS(radii.md)};
    padding: ${unsafeCSS(spacing.lg)};
    margin-bottom: ${unsafeCSS(spacing.md)};
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }
  .sm-state.error {
    color: ${unsafeCSS(colors.statusWarn)};
  }

  /* --- Sticky toolbar --- */
  .sm-toolbar {
    position: sticky;
    top: 0;
    z-index: 3;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${unsafeCSS(spacing.md)};
    margin: 0 -${unsafeCSS(spacing.xl)} ${unsafeCSS(spacing.sm)};
    padding: ${unsafeCSS(spacing.md)} ${unsafeCSS(spacing.xl)};
    border-bottom: 1px solid transparent;
    transition:
      background 0.18s ease,
      border-color 0.18s ease,
      box-shadow 0.18s ease;
  }
  .sm-toolbar.is-stuck {
    background: color-mix(in srgb, ${unsafeCSS(colors.bgCard)} 88%, transparent);
    backdrop-filter: blur(10px);
    border-bottom-color: ${unsafeCSS(colors.borderControl)};
    box-shadow: 0 10px 24px rgba(0, 0, 0, 0.5);
  }
  .sm-search {
    position: relative;
    display: flex;
    flex: 1 1 220px;
    min-width: 0;
  }
  .sm-field {
    box-sizing: border-box;
    min-height: 30px;
    background: ${unsafeCSS(colors.bgBase)};
    border: 1px solid ${unsafeCSS(colors.borderControl)};
    border-radius: ${unsafeCSS(radii.sm)};
    color: ${unsafeCSS(colors.textPrimary)};
    font: ${unsafeCSS(fonts.sizeSm)} ${unsafeCSS(fonts.mono)};
    padding: 5px 9px;
  }
  .sm-search .sm-field {
    width: 100%;
    padding-right: 32px;
    text-overflow: ellipsis;
  }
  .sm-field::placeholder {
    color: ${unsafeCSS(colors.textMuted)};
    opacity: 1;
  }
  .sm-key,
  .sm-clear {
    position: absolute;
    top: 50%;
    right: 6px;
    transform: translateY(-50%);
    min-width: 20px;
    padding: 1px 5px;
    border: 1px solid ${unsafeCSS(colors.borderControl)};
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgControl)};
    color: ${unsafeCSS(colors.textSecondary)};
    font: ${unsafeCSS(fonts.sizeSm)} ${unsafeCSS(fonts.mono)};
    text-align: center;
  }
  .sm-key {
    box-sizing: border-box;
    pointer-events: none;
  }
  .sm-clear {
    cursor: pointer;
  }
  .sm-clear:hover {
    ${unsafeCSS(controlHoverDeclarations)}
  }
  .sm-count {
    margin-left: auto;
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }
  /* Keeps its place while hidden, so the rows never move when the bar sticks. */
  .sm-profile {
    visibility: hidden;
    opacity: 0;
    transform: translateY(-6px);
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    border-radius: 999px;
    transition:
      opacity 0.18s ease,
      transform 0.18s ease,
      visibility 0.18s;
  }
  .is-stuck .sm-profile {
    visibility: visible;
    opacity: 1;
    transform: none;
  }

  /* --- Rows --- */
  .sm-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .sm-row {
    border: 1px solid ${unsafeCSS(colors.borderControl)};
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgCard)};
  }
  .sm-row:hover {
    border-color: ${unsafeCSS(colors.accentHover)};
  }
  .sm-row-main {
    display: grid;
    grid-template-columns: 116px 108px minmax(0, 1fr);
    gap: ${unsafeCSS(spacing.md)};
    align-items: center;
    padding: ${unsafeCSS(spacing.md)} ${unsafeCSS(spacing.lg)};
  }
  .sm-id {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: ${unsafeCSS(colors.textAccent)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    font-weight: 700;
  }
  .sm-status {
    width: fit-content;
    padding: 2px 7px;
    border-radius: ${unsafeCSS(radii.sm)};
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .sm-run-info {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .sm-run-title {
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: ${unsafeCSS(fonts.sizeMd)};
    font-weight: 700;
    line-height: 1.35;
    overflow-wrap: anywhere;
  }
  .sm-run-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 12px;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 11px;
    line-height: 1.35;
    overflow-wrap: anywhere;
  }
  .sm-meta-strong {
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .sm-actions {
    display: flex;
    gap: ${unsafeCSS(spacing.md)};
    justify-content: flex-end;
    align-items: center;
  }
  @media (max-width: 860px) {
    .sm-backdrop {
      padding: 12px 8px;
    }
    .sm-panel {
      max-height: calc(100vh - 24px);
    }
    .sm-row-main {
      grid-template-columns: auto minmax(0, 1fr);
    }
    .sm-run-info,
    .sm-actions {
      grid-column: 1 / -1;
      justify-content: flex-start;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .sm-btn,
    .sm-toolbar,
    .sm-profile {
      transition: none;
    }
  }
`;
