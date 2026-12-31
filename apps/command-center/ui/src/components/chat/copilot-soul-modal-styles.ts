import { html } from 'lit';

import { colors, fonts, radii, shadows, spacing } from '../../styles/theme-tokens.js';

const COPILOT_SOUL_MODAL_CSS = `
    copilot-soul-modal .csm-backdrop {
      position: fixed;
      inset: 0;
      z-index: 90;
      background: rgba(8, 8, 18, 0.72);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: ${spacing.lg};
    }
    copilot-soul-modal .csm-dialog {
      width: min(760px, 100%);
      max-height: min(86vh, 780px);
      display: flex;
      flex-direction: column;
      background: ${colors.bgSurface};
      color: ${colors.textPrimary};
      border: 1px solid #323252;
      border-radius: ${radii.lg};
      box-shadow: ${shadows.elevated};
      font-family: ${fonts.mono};
      font-size: ${fonts.sizeSm};
      overflow: hidden;
    }
    copilot-soul-modal .csm-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 12px 16px;
      border-bottom: 1px solid #262640;
      background: ${colors.bgCard};
    }
    copilot-soul-modal .csm-tabs {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    copilot-soul-modal .csm-tab {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 10px;
      border-radius: ${radii.md};
      border: 1px solid #35355a;
      background: ${colors.bgBase};
      color: ${colors.textSecondary};
      font-family: ${fonts.mono};
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    copilot-soul-modal .csm-tab--active {
      border-color: ${colors.accent};
      color: ${colors.textPrimary};
      background: rgba(99, 102, 241, 0.16);
    }
    copilot-soul-modal .csm-badge {
      padding: 1px 7px;
      border-radius: 999px;
      font-size: 10px;
      font-weight: 600;
      border: 1px solid #35355a;
      color: ${colors.textSecondary};
      background: ${colors.bgSurface};
    }
    copilot-soul-modal .csm-badge--custom {
      border-color: ${colors.accent};
      color: ${colors.accentHover};
      background: rgba(99, 102, 241, 0.18);
    }
    copilot-soul-modal .csm-body {
      display: flex;
      flex-direction: column;
      gap: 10px;
      padding: 14px 16px;
      min-height: 0;
      flex: 1;
      overflow-y: auto;
    }
    copilot-soul-modal .csm-memory-toggle-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 12px;
      border-radius: ${radii.md};
      border: 1px solid #2c2c48;
      background: ${colors.bgCard};
    }
    copilot-soul-modal .csm-memory-toggle-copy {
      display: flex;
      flex-direction: column;
      gap: 3px;
      font-size: 11px;
      color: ${colors.textSecondary};
    }
    copilot-soul-modal .csm-memory-toggle-copy strong {
      font-size: 12px;
      color: ${colors.textPrimary};
    }
    copilot-soul-modal .csm-toggle {
      min-width: 56px;
      padding: 5px 12px;
      border-radius: 999px;
      border: 1px solid #3b3b64;
      background: ${colors.bgBase};
      color: ${colors.textSecondary};
      font-family: ${fonts.mono};
      font-size: 12px;
      font-weight: 700;
      cursor: pointer;
    }
    copilot-soul-modal .csm-toggle--on {
      border-color: #22c55e;
      background: rgba(34, 197, 94, 0.18);
      color: #86efac;
    }
    copilot-soul-modal .csm-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      font-size: 11px;
      color: ${colors.textSecondary};
    }
    copilot-soul-modal .csm-path {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 100%;
    }
    copilot-soul-modal .csm-bytes--over {
      color: #fca5a5;
      font-weight: 600;
    }
    copilot-soul-modal .csm-budget-track {
      width: 100%;
      height: 6px;
      border-radius: 999px;
      background: #1d1d34;
      overflow: hidden;
    }
    copilot-soul-modal .csm-budget-fill {
      height: 100%;
      border-radius: 999px;
      transition: width 120ms ease;
    }
    copilot-soul-modal .csm-budget-fill--normal {
      background: ${colors.accent};
    }
    copilot-soul-modal .csm-budget-fill--warning {
      background: #f59e0b;
    }
    copilot-soul-modal .csm-budget-fill--over {
      background: #ef4444;
    }
    copilot-soul-modal voice-field {
      display: flex;
      flex: 1 0 auto;
      flex-direction: column;
    }
    copilot-soul-modal .csm-editor {
      width: 100%;
      min-height: 180px;
      flex: 1;
      resize: vertical;
      box-sizing: border-box;
      padding: 12px;
      border-radius: ${radii.md};
      border: 1px solid #323252;
      background: ${colors.bgInput};
      color: ${colors.textPrimary};
      font-family: ${fonts.mono};
      font-size: 12px;
      line-height: 1.5;
    }
    copilot-soul-modal .csm-editor:focus {
      outline: 2px solid ${colors.accentHover};
      outline-offset: 1px;
    }
    copilot-soul-modal .csm-banner {
      padding: 8px 10px;
      border-radius: ${radii.md};
      font-size: 12px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }
    copilot-soul-modal .csm-banner--error {
      border: 1px solid rgba(255, 68, 68, 0.45);
      background: rgba(255, 68, 68, 0.12);
      color: #fca5a5;
    }
    copilot-soul-modal .csm-banner--notice {
      border: 1px solid rgba(99, 102, 241, 0.45);
      background: rgba(99, 102, 241, 0.14);
      color: ${colors.textPrimary};
    }
    copilot-soul-modal .csm-banner--warning {
      border: 1px solid rgba(245, 158, 11, 0.5);
      background: rgba(245, 158, 11, 0.12);
      color: #f6c453;
    }
    copilot-soul-modal .csm-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      padding: 12px 16px;
      border-top: 1px solid #262640;
      background: ${colors.bgCard};
    }
    copilot-soul-modal .csm-footer-actions {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    copilot-soul-modal .csm-bundled {
      border: 1px solid #2c2c48;
      border-radius: ${radii.md};
      background: ${colors.bgCard};
    }
    copilot-soul-modal .csm-bundled summary {
      padding: 8px 12px;
      cursor: pointer;
      font-weight: 600;
      color: ${colors.textPrimary};
    }
    copilot-soul-modal .csm-bundled pre {
      margin: 0;
      padding: 0 12px 12px;
      max-height: 240px;
      overflow: auto;
      white-space: pre-wrap;
      color: ${colors.textSecondary};
      font-family: ${fonts.mono};
      font-size: 11px;
      line-height: 1.5;
    }
    copilot-soul-modal .csm-layer-label {
      font-weight: 600;
      color: ${colors.textPrimary};
    }
`;

export function renderCopilotSoulModalStyles() {
  return html`<style>
    ${COPILOT_SOUL_MODAL_CSS}
  </style>`;
}
