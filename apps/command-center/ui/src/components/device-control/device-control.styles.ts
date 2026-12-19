import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, shadows, spacing } from '../../styles/theme-tokens.js';

/** Buttons, pills and inputs shared by the hub, the panel, its drawer and the floating window. */
export const deviceUiStyles = css`
  :host {
    --dc-border: color-mix(
      in srgb,
      ${unsafeCSS(colors.textMuted)} 45%,
      ${unsafeCSS(colors.bgCard)}
    );
    box-sizing: border-box;
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  *,
  *::before,
  *::after {
    box-sizing: border-box;
  }
  button {
    font: inherit;
    color: ${unsafeCSS(colors.textPrimary)};
    background: ${unsafeCSS(colors.bgCard)};
    border: 1px solid var(--dc-border);
    border-radius: ${unsafeCSS(radii.sm)};
    padding: 4px 8px;
    cursor: pointer;
  }
  button:hover:not(:disabled) {
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  button:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
  button:focus-visible,
  input:focus-visible,
  select:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accentHover)};
    outline-offset: 1px;
  }
  button.primary,
  button[aria-pressed='true'] {
    background: ${unsafeCSS(colors.accent)};
    border-color: ${unsafeCSS(colors.accent)};
    color: #fff;
  }
  button.ok {
    color: ${unsafeCSS(colors.statusOk)};
    border-color: ${unsafeCSS(colors.statusOk)}66;
  }
  input,
  select {
    font: inherit;
    min-width: 0;
    width: 100%;
    padding: 5px 7px;
    color: ${unsafeCSS(colors.textPrimary)};
    background: ${unsafeCSS(colors.bgInput)};
    border: 1px solid var(--dc-border);
    border-radius: ${unsafeCSS(radii.sm)};
  }
  .pill {
    display: inline-block;
    max-width: 100%;
    padding: 1px 6px;
    border: 1px solid var(--dc-border);
    border-radius: ${unsafeCSS(radii.sm)};
    color: ${unsafeCSS(colors.textSecondary)};
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .pill[data-tone='run'],
  .pill[data-tone='foreign'] {
    color: ${unsafeCSS(colors.statusWarn)};
    border-color: ${unsafeCSS(colors.statusWarn)}59;
  }
  .pill[data-tone='human'] {
    color: ${unsafeCSS(colors.statusOk)};
    border-color: ${unsafeCSS(colors.statusOk)}59;
  }
  .pill[data-tone='error'] {
    color: ${unsafeCSS(colors.statusFail)};
    border-color: ${unsafeCSS(colors.statusFail)}66;
  }
  .dot {
    width: 7px;
    height: 7px;
    flex: none;
    border-radius: 50%;
    background: ${unsafeCSS(colors.textMuted)};
  }
  .dot[data-state='running'] {
    background: ${unsafeCSS(colors.statusOk)};
  }
  .dot[data-state='error'] {
    background: ${unsafeCSS(colors.statusFail)};
  }
  .muted {
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .problem {
    color: ${unsafeCSS(colors.statusFail)};
  }
  .spacer {
    flex: 1;
  }
`;

export const deviceControlPanelStyles = css`
  :host {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    height: 100%;
    container-type: inline-size;
    background: ${unsafeCSS(colors.bgBase)};
  }
  .main {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }
  .bar {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    align-items: center;
    gap: ${unsafeCSS(spacing.md)};
    padding: 6px 10px;
    background: ${unsafeCSS(colors.bgSurface)};
    border-bottom: 1px solid var(--dc-border);
  }
  .bar.held {
    background: color-mix(
      in srgb,
      ${unsafeCSS(colors.statusOk)} 12%,
      ${unsafeCSS(colors.bgSurface)}
    );
  }
  /* One line whatever the numbers say: a wrap would move the picture under a finger. */
  .bar.foot {
    flex-wrap: nowrap;
    border-bottom: none;
    border-top: 1px solid var(--dc-border);
  }
  .hud {
    display: flex;
    flex: 1;
    align-items: center;
    gap: 8px;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
  }
  .hud > * {
    flex: none;
  }
  .bar strong {
    font-weight: 600;
  }
  .message {
    flex: none;
    margin: 0;
    padding: 6px 10px;
    line-height: 1.45;
    border-bottom: 1px solid var(--dc-border);
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .stage {
    position: relative;
    display: flex;
    flex: 1;
    min-height: 0;
    background: #000;
    outline: none;
    touch-action: none;
    user-select: none;
  }
  .stage[data-input='on'] {
    cursor: crosshair;
  }
  .stage:focus-visible,
  .stage[data-input='on']:focus {
    box-shadow: inset 0 0 0 2px ${unsafeCSS(colors.accentHover)};
  }
  .stage stream-feed {
    flex: 1;
    min-width: 0;
  }
  .empty {
    margin: auto;
    max-width: 340px;
    padding: 16px;
    text-align: center;
    line-height: 1.5;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .empty button {
    margin-top: 10px;
  }
  device-tools-drawer {
    width: 270px;
    flex: none;
  }
  @container (max-width: 620px) {
    .frame {
      flex-direction: column;
    }
    device-tools-drawer {
      width: auto;
      max-height: 45%;
    }
  }
  .frame {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
  }
  dialog {
    width: min(440px, calc(100vw - 32px));
    padding: 16px;
    color: ${unsafeCSS(colors.textPrimary)};
    background: ${unsafeCSS(colors.bgSurface)};
    border: 1px solid var(--dc-border);
    border-radius: ${unsafeCSS(radii.lg)};
    box-shadow: ${unsafeCSS(shadows.elevated)};
    line-height: 1.5;
  }
  dialog::backdrop {
    background: rgba(0, 0, 0, 0.6);
  }
  dialog h2 {
    margin: 0 0 8px;
    font-size: ${unsafeCSS(fonts.sizeMd)};
  }
  dialog p {
    margin: 0 0 10px;
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }
  dialog .actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 14px;
  }
`;
