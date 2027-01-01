import { html } from 'lit';

import { colors, fonts } from '../../styles/theme-tokens.js';

const PAIRING_PANEL_CSS = `
      farm-app .pairing-overlay {
        position: fixed;
        inset: 0;
        box-sizing: border-box;
        width: 100%;
        height: 100%;
        max-width: none;
        max-height: none;
        border: 0;
        color: inherit;
        background: rgba(0, 0, 0, 0.68);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 24px;
      }
      farm-app .pairing-card {
        width: min(460px, calc(100vw - 48px));
        max-height: calc(100vh - 48px);
        overflow-y: auto;
        background: ${colors.bgSurface};
        border: 1px solid ${colors.bgCardHover};
        border-radius: 14px;
        box-shadow: 0 24px 80px rgba(0, 0, 0, 0.5);
        padding: 22px;
      }
      farm-app .pairing-header {
        display: flex;
        gap: 16px;
        align-items: flex-start;
        justify-content: space-between;
        margin-bottom: 18px;
      }
      farm-app .pairing-title {
        color: ${colors.textPrimary};
        font-size: ${fonts.sizeXl};
        font-weight: 800;
        margin: 0 0 6px;
      }
      farm-app .pairing-card:focus {
        outline: none;
      }
      farm-app .pairing-card :is(button, a, summary, input, select):focus-visible {
        outline: 2px solid ${colors.accent};
        outline-offset: 2px;
      }
      farm-app .pairing-copy,
      farm-app .pairing-empty,
      farm-app .pairing-expiry {
        color: ${colors.textSecondary};
        font-size: ${fonts.sizeSm};
        line-height: 1.45;
      }
      farm-app .pairing-companion-banner {
        display: flex;
        flex-direction: column;
        gap: 8px;
        margin: 14px 0;
        padding: 10px 12px;
        background: ${colors.bgCard};
        border: 1px solid ${colors.bgCardHover};
        border-radius: 10px;
        color: ${colors.textSecondary};
        font-size: ${fonts.sizeSm};
      }
      farm-app .pairing-companion-links {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        min-width: 0;
      }
      farm-app .pairing-companion-links a {
        border: 1px solid ${colors.bgCardHover};
        border-radius: 999px;
        color: ${colors.accent};
        font-size: ${fonts.sizeXs};
        font-weight: 700;
        padding: 3px 9px;
        text-decoration: none;
        overflow-wrap: anywhere;
      }
      farm-app .pairing-companion-links a:hover {
        border-color: ${colors.accent};
      }
      farm-app .pairing-close {
        width: 30px;
        height: 30px;
        border: 1px solid ${colors.bgCardHover};
        border-radius: 8px;
        background: ${colors.bgCard};
        color: ${colors.textSecondary};
        cursor: pointer;
        font-size: 20px;
        line-height: 1;
      }
      farm-app .pairing-close:hover,
      farm-app .pairing-link button:hover {
        border-color: ${colors.accent};
        color: ${colors.textPrimary};
      }
      farm-app .pairing-submit:hover:not(:disabled) {
        filter: brightness(1.1);
      }
      farm-app .pairing-label {
        display: block;
        color: ${colors.textSecondary};
        font-size: ${fonts.sizeXs};
        font-weight: 800;
        text-transform: uppercase;
        margin: 12px 0 6px;
      }
      farm-app .pairing-input {
        width: 100%;
        box-sizing: border-box;
        background: ${colors.bgInput};
        color: ${colors.textPrimary};
        border: 1px solid ${colors.bgCardHover};
        border-radius: 8px;
        padding: 11px 12px;
        font-family: ${fonts.mono};
        font-size: ${fonts.sizeSm};
      }
      farm-app .pairing-submit {
        width: 100%;
        margin-top: 16px;
        background: ${colors.accent};
        color: white;
        border: none;
        border-radius: 8px;
        padding: 12px;
        font-family: ${fonts.mono};
        font-size: ${fonts.sizeMd};
        font-weight: 800;
        cursor: pointer;
      }
      farm-app .pairing-submit:disabled {
        cursor: not-allowed;
        opacity: 0.55;
      }
      farm-app .pairing-error {
        background: ${colors.statusFail}18;
        border: 1px solid ${colors.statusFail}55;
        border-radius: 8px;
        color: ${colors.statusFail};
        font-size: ${fonts.sizeSm};
        padding: 10px;
        margin-bottom: 12px;
      }
      farm-app .pairing-warning {
        background: ${colors.statusWarn}18;
        border: 1px solid ${colors.statusWarn}55;
        border-radius: 8px;
        color: ${colors.statusWarn};
        font-size: ${fonts.sizeSm};
        line-height: 1.45;
        padding: 10px;
        margin-bottom: 12px;
      }
      farm-app .pairing-status-grid {
        display: grid;
        gap: 8px;
        margin-bottom: 16px;
      }
      farm-app .pairing-detected {
        display: grid;
        gap: 6px;
        margin: 12px 0 16px;
      }
      farm-app .pairing-detected > span {
        color: ${colors.textMuted};
        font-size: ${fonts.sizeXs};
        font-weight: 800;
        text-transform: uppercase;
      }
      farm-app .pairing-detected-row {
        align-items: center;
        background: ${colors.bgCard};
        border: 1px solid ${colors.bgCardHover};
        border-radius: 8px;
        cursor: pointer;
        display: grid;
        gap: 10px;
        grid-template-columns: auto minmax(0, 1fr);
        padding: 8px 10px;
      }
      farm-app .pairing-detected-row strong,
      farm-app .pairing-detected-row code {
        display: block;
      }
      farm-app .pairing-detected-row strong {
        color: ${colors.textPrimary};
        font-size: ${fonts.sizeSm};
      }
      farm-app .pairing-detected-row code {
        color: ${colors.textSecondary};
        font-family: ${fonts.mono};
        font-size: ${fonts.sizeXs};
        overflow-wrap: anywhere;
      }
      farm-app .pairing-target-toggle {
        align-items: center;
        color: ${colors.textPrimary};
        cursor: pointer;
        display: flex;
        font-size: ${fonts.sizeSm};
        font-weight: 700;
        gap: 8px;
        margin: 12px 0 8px;
      }
      farm-app .pairing-status-grid div {
        background: ${colors.bgCard};
        border: 1px solid ${colors.bgCardHover};
        border-radius: 8px;
        padding: 9px 10px;
      }
      farm-app .pairing-status-grid span {
        display: block;
        color: ${colors.textMuted};
        font-size: ${fonts.sizeXs};
        font-weight: 800;
        margin-bottom: 4px;
        text-transform: uppercase;
      }
      farm-app .pairing-status-grid strong {
        display: block;
        color: ${colors.textPrimary};
        font-size: ${fonts.sizeSm};
        font-weight: 700;
        overflow-wrap: anywhere;
      }
      farm-app .pairing-access,
      farm-app .pairing-authority-advanced {
        border: 1px solid ${colors.bgCardHover};
        border-radius: 8px;
        margin: 12px 0 16px;
        padding: 10px;
      }
      farm-app .pairing-access summary,
      farm-app .pairing-authority-advanced summary {
        color: ${colors.textPrimary};
        cursor: pointer;
        font-size: ${fonts.sizeSm};
        font-weight: 800;
      }
      farm-app .pairing-access[open] summary,
      farm-app .pairing-authority-advanced[open] summary {
        margin-bottom: 8px;
      }
      farm-app .pairing-access-list {
        display: grid;
        gap: 8px;
        margin-top: 10px;
      }
      farm-app .pairing-access-principal {
        background: ${colors.bgCard};
        border: 1px solid ${colors.bgCardHover};
        border-radius: 8px;
        padding: 9px;
      }
      farm-app .pairing-access-heading,
      farm-app .pairing-access-credential {
        align-items: center;
        display: flex;
        gap: 10px;
        justify-content: space-between;
      }
      farm-app .pairing-access-heading {
        color: ${colors.textPrimary};
        font-size: ${fonts.sizeSm};
        margin-bottom: 7px;
      }
      farm-app .pairing-access-heading span {
        color: ${colors.textMuted};
        font-size: ${fonts.sizeXs};
      }
      farm-app .pairing-access-credential + .pairing-access-credential {
        border-top: 1px solid ${colors.bgCardHover};
        margin-top: 7px;
        padding-top: 7px;
      }
      farm-app .pairing-access-credential > span,
      farm-app .pairing-access-credential strong,
      farm-app .pairing-access-credential code {
        display: block;
        min-width: 0;
      }
      farm-app .pairing-access-credential strong {
        color: ${colors.textSecondary};
        font-size: ${fonts.sizeXs};
      }
      farm-app .pairing-access-credential code {
        color: ${colors.textMuted};
        font-size: 10px;
        overflow-wrap: anywhere;
      }
      farm-app .pairing-access-credential button {
        background: transparent;
        border: 1px solid ${colors.statusFail}66;
        border-radius: 6px;
        color: ${colors.statusFail};
        cursor: pointer;
        font: 700 ${fonts.sizeXs} ${fonts.mono};
        padding: 6px 8px;
      }
      farm-app .pairing-access-credential button:disabled {
        cursor: not-allowed;
        opacity: 0.5;
      }
      farm-app .pairing-qr-wrap {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 10px;
        margin-top: 18px;
      }
      farm-app .pairing-qr {
        width: 260px;
        height: 260px;
        image-rendering: pixelated;
        background: white;
        border-radius: 10px;
        padding: 10px;
      }
      farm-app .pairing-link {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: center;
        gap: 8px;
      }
      farm-app .pairing-link select,
      farm-app .pairing-link button {
        background: transparent;
        border: 1px solid ${colors.bgCardHover};
        border-radius: 6px;
        color: inherit;
        cursor: pointer;
        font: 700 ${fonts.sizeXs} ${fonts.mono};
        padding: 6px 8px;
      }
      farm-app .pairing-link a {
        color: ${colors.accent};
        font-size: ${fonts.sizeSm};
      }
      farm-app .pairing-link-status {
        flex-basis: 100%;
        text-align: center;
      }
      farm-app .pairing-empty {
        margin-top: 16px;
        border: 1px dashed ${colors.bgCardHover};
        border-radius: 10px;
        padding: 16px;
        text-align: center;
      }
`;

export function renderPairingPanelStyles() {
  return html`<style>
    ${PAIRING_PANEL_CSS}
  </style>`;
}
