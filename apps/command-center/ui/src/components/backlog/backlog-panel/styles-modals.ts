import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../../styles/theme-tokens.js';

export const backlogModalStyles = css`
  .dispatch-meta-grid {
    display: grid;
    gap: 6px;
    grid-template-columns: repeat(auto-fit, minmax(135px, 1fr));
  }
  .dispatch-meta-cell {
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.sm)};
    display: grid;
    gap: 2px;
    min-width: 0;
    padding: 7px 8px;
  }
  .dispatch-meta-label {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
    text-transform: uppercase;
  }
  .dispatch-meta-value {
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    line-height: 1.35;
    overflow-wrap: anywhere;
  }
  .dispatch-review-pipeline {
    align-items: center;
    display: flex;
    gap: 4px;
    min-width: 0;
    overflow: hidden;
  }
  .dispatch-review-segment {
    background: ${unsafeCSS(colors.statusUnknown)};
    border-radius: 2px;
    flex: 1 1 18px;
    height: 4px;
    max-width: 32px;
    min-width: 10px;
    opacity: 0.55;
  }
  .dispatch-review-label {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .spec-attachment {
    border: 1px solid ${unsafeCSS(colors.accent)}44;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.accent)}0d;
    color: inherit;
    cursor: pointer;
    display: flex;
    gap: ${unsafeCSS(spacing.sm)};
    justify-content: space-between;
    align-items: center;
    padding: ${unsafeCSS(spacing.sm)};
    text-align: left;
    width: 100%;
  }
  .spec-attachment:hover {
    border-color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.accent)}11;
  }
  .spec-path {
    color: ${unsafeCSS(colors.accent)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    margin-top: 4px;
    overflow-wrap: anywhere;
  }
  .spec-attachment-main {
    min-width: 0;
  }
  .spec-raw {
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgBase)};
    color: ${unsafeCSS(colors.textPrimary)};
    font: inherit;
    line-height: 1.5;
    margin: 0;
    overflow: auto;
    padding: ${unsafeCSS(spacing.md)};
    white-space: pre-wrap;
    max-height: min(68vh, 720px);
  }
  .spec-markdown {
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgBase)};
    color: ${unsafeCSS(colors.textPrimary)};
    line-height: 1.55;
    max-height: min(68vh, 720px);
    overflow: auto;
    padding: ${unsafeCSS(spacing.lg)};
  }
  .spec-markdown h1,
  .spec-markdown h2,
  .spec-markdown h3 {
    margin: 0 0 ${unsafeCSS(spacing.sm)};
  }
  .spec-markdown p,
  .spec-markdown ul,
  .spec-markdown ol,
  .spec-markdown pre {
    margin-top: 0;
  }
  .modal-backdrop {
    position: fixed;
    inset: 0;
    z-index: 30;
    display: grid;
    place-items: center;
    padding: ${unsafeCSS(spacing.lg)};
    background: rgb(0 0 0 / 0.58);
  }
  .runner-modal {
    width: min(560px, calc(100vw - 32px));
    max-height: min(760px, calc(100vh - 32px));
    overflow: auto;
    border: 1px solid ${unsafeCSS(colors.accent)}55;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgCard)};
    box-shadow: 0 20px 60px rgb(0 0 0 / 0.35);
    color: ${unsafeCSS(colors.textPrimary)};
    display: grid;
    gap: ${unsafeCSS(spacing.md)};
    padding: ${unsafeCSS(spacing.lg)};
  }
  .runner-modal header,
  .runner-modal footer {
    display: flex;
    flex-wrap: wrap;
    gap: ${unsafeCSS(spacing.md)};
    justify-content: space-between;
    align-items: flex-start;
  }
  .runner-modal footer {
    justify-content: flex-end;
  }
  .session-card {
    border: 1px solid ${unsafeCSS(colors.accent)}44;
    border-radius: ${unsafeCSS(radii.sm)};
    padding: ${unsafeCSS(spacing.md)};
    display: grid;
    gap: ${unsafeCSS(spacing.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
  }
  .session-card header {
    display: flex;
    flex-wrap: wrap;
    gap: ${unsafeCSS(spacing.md)};
    justify-content: space-between;
    align-items: flex-start;
  }
  .session-card code {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .runner-modal .grid {
    display: grid;
    gap: ${unsafeCSS(spacing.md)};
  }
  .runner-modal .full {
    grid-column: 1 / -1;
  }
  .runner-modal .field,
  .runner-modal label.full {
    display: grid;
    gap: 6px;
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .runner-modal input {
    width: 100%;
    box-sizing: border-box;
  }
  .dispatch-config-modal {
    width: min(920px, calc(100vw - 32px));
    max-height: min(760px, calc(100vh - 32px));
    overflow: auto;
    border: 1px solid ${unsafeCSS(colors.accent)}55;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgCard)};
    box-shadow: 0 20px 60px rgb(0 0 0 / 0.35);
    color: ${unsafeCSS(colors.textPrimary)};
    display: grid;
    gap: ${unsafeCSS(spacing.md)};
    padding: ${unsafeCSS(spacing.lg)};
  }
  .dispatch-config-modal header,
  .config-grid {
    display: flex;
    flex-wrap: wrap;
    gap: ${unsafeCSS(spacing.md)};
    justify-content: space-between;
    align-items: flex-start;
  }
  .dispatch-config-modal h3,
  .dispatch-config-modal p {
    margin: 0;
  }
  .config-field,
  .config-check,
  .slot-picker {
    display: grid;
    gap: 5px;
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .config-field {
    flex: 1 1 110px;
  }
  .config-check {
    align-items: center;
    flex: 2 1 260px;
  }
  .config-check span {
    display: grid;
    gap: 3px;
  }
  .config-check small {
    color: ${unsafeCSS(colors.textMuted)};
    line-height: 1.4;
  }
  .launch-row {
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.sm)};
    padding: ${unsafeCSS(spacing.sm)};
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
    gap: 6px;
    align-items: end;
  }
  .launch-row dispatch-config-editor {
    grid-column: 1 / -1;
  }
  .launch-row .wide {
    grid-column: span 2;
  }
  /* Column tracks come from --work-inventory-columns on the shared shell.
     Do not hardcode a second grid here or the TS column widths go dead. */
  .compact-row,
  .table-head,
  .work-inventory-head,
  .work-inventory-row {
    align-items: center;
    display: grid;
    gap: 8px;
    grid-template-columns: var(--work-inventory-columns);
  }
  .compact-row {
    background: ${unsafeCSS(colors.bgSurface)};
    border: 1px solid transparent;
    border-radius: ${unsafeCSS(radii.sm)};
    cursor: pointer;
    min-height: 28px;
    padding: 4px 8px;
  }
  .compact-row:hover {
    background: ${unsafeCSS(colors.bgCard)};
    border-color: ${unsafeCSS(colors.textMuted)}33;
  }
`;
