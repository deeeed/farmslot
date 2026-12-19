import { html } from 'lit';

import { colors, fonts } from '../../styles/theme-tokens.js';

export const NATIVE_SKILLS_PICKER_STYLE = html`<style>
  .skills-modal-backdrop {
    position: fixed;
    inset: 0;
    z-index: 90;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
    background: rgba(6, 8, 16, 0.72);
    backdrop-filter: blur(2px);
  }
  .skills-picker {
    display: flex;
    flex-direction: column;
    gap: 10px;
    width: min(640px, 94vw);
    max-height: min(82vh, 680px);
    padding: 14px;
    border: 1px solid #2a2a46;
    border-radius: 10px;
    background: ${colors.bgSurface};
    color: ${colors.textPrimary};
    box-shadow: 0 18px 48px rgba(0, 0, 0, 0.65);
    font-size: 12px;
  }
  .skills-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .skills-title-group {
    display: flex;
    align-items: baseline;
    gap: 8px;
  }
  .skills-title {
    margin: 0;
    font-size: 14px;
    font-weight: 700;
    color: ${colors.textPrimary};
  }
  .skills-count {
    font-size: 11px;
    color: ${colors.textSecondary};
    font-family: ${fonts.mono};
  }
  .skills-close {
    border: 1px solid #2f2f4d;
    border-radius: 6px;
    background: ${colors.bgCard};
    color: ${colors.textSecondary};
    padding: 4px 8px;
    font-size: 11px;
    cursor: pointer;
  }
  .skills-close:hover {
    color: ${colors.textPrimary};
    background: ${colors.bgCardHover};
  }
  .skills-search-row {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .skills-search-input {
    width: 100%;
    box-sizing: border-box;
    padding: 8px 10px;
    border: 1px solid #303052;
    border-radius: 7px;
    background: ${colors.bgInput};
    color: ${colors.textPrimary};
    font-size: 12px;
  }
  .skills-search-input:focus {
    outline: none;
    border-color: ${colors.accent};
  }
  .skills-source-tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .skills-source-tab {
    border: 1px solid #2b2b48;
    border-radius: 999px;
    background: ${colors.bgCard};
    color: ${colors.textSecondary};
    padding: 3px 9px;
    font-size: 11px;
    cursor: pointer;
  }
  .skills-source-tab[aria-pressed='true'] {
    border-color: ${colors.accent};
    background: rgba(99, 102, 241, 0.22);
    color: ${colors.textPrimary};
  }
  .skills-list {
    margin: 0;
    padding: 0;
    list-style: none;
    overflow-y: auto;
    display: grid;
    gap: 8px;
    min-height: 0;
    flex: 1;
  }
  .skill-row {
    display: grid;
    gap: 6px;
    padding: 10px;
    border: 1px solid #252540;
    border-radius: 8px;
    background: ${colors.bgCard};
  }
  .skill-row--selected {
    border-color: ${colors.accent};
    background: rgba(99, 102, 241, 0.14);
  }
  .skill-row-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .skill-identity {
    display: flex;
    align-items: center;
    gap: 7px;
    flex-wrap: wrap;
    min-width: 0;
    cursor: pointer;
  }
  .skill-name {
    font-family: ${fonts.mono};
    font-weight: 700;
    color: ${colors.textPrimary};
  }
  .skill-source-badge {
    display: inline-flex;
    align-items: center;
    padding: 1px 6px;
    border-radius: 999px;
    border: 1px solid #35355a;
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.02em;
    color: ${colors.textSecondary};
    background: rgba(255, 255, 255, 0.04);
  }
  .skill-source-badge--workspace {
    border-color: rgba(0, 255, 136, 0.35);
    color: ${colors.statusOk};
    background: rgba(0, 255, 136, 0.08);
  }
  .skill-source-badge--bundled {
    border-color: rgba(99, 102, 241, 0.5);
    color: ${colors.accentHover};
    background: rgba(99, 102, 241, 0.14);
  }
  .skill-source-badge--user {
    border-color: rgba(255, 204, 0, 0.35);
    color: ${colors.statusWarn};
    background: rgba(255, 204, 0, 0.08);
  }
  .skill-arg-hint {
    font-family: ${fonts.mono};
    font-size: 10px;
    color: ${colors.textSecondary};
  }
  .skill-row-actions {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .skill-row-btn {
    border: 1px solid #323255;
    border-radius: 6px;
    background: ${colors.bgSurface};
    color: ${colors.textPrimary};
    padding: 4px 9px;
    font-size: 11px;
    cursor: pointer;
  }
  .skill-row-btn:hover {
    background: ${colors.bgCardHover};
  }
  .skill-row-btn--primary {
    border-color: ${colors.accent};
    background: rgba(99, 102, 241, 0.24);
    color: ${colors.textPrimary};
    font-weight: 600;
  }
  .skill-row-btn--primary:hover {
    background: rgba(99, 102, 241, 0.38);
  }
  .skill-description {
    margin: 0 0 0 22px;
    font-size: 12px;
    line-height: 1.45;
    color: ${colors.textSecondary};
    display: -webkit-box;
    -webkit-line-clamp: 3;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .skill-args-bar {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-left: 22px;
    flex-wrap: wrap;
  }
  .skill-args-input {
    flex: 1;
    min-width: 180px;
    padding: 5px 8px;
    border: 1px solid #303052;
    border-radius: 6px;
    background: ${colors.bgInput};
    color: ${colors.textPrimary};
    font-family: ${fonts.mono};
    font-size: 11px;
  }
  .skill-args-input:focus {
    outline: none;
    border-color: ${colors.accent};
  }
  .skills-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    padding-top: 8px;
    border-top: 1px solid #252540;
  }
  .skills-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .skills-muted {
    color: ${colors.textMuted};
    font-size: 11px;
  }
</style>`;
