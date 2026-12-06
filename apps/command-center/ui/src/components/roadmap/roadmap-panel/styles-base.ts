import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../../styles/theme-tokens.js';

export const roadmapPanelBaseStyles = css`
  :host {
    box-sizing: border-box;
    display: block;
    height: 100%;
    min-height: 0;
    overflow: hidden;
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
    padding: ${unsafeCSS(spacing.lg)};
  }
  .shell {
    display: grid;
    gap: ${unsafeCSS(spacing.md)};
    max-height: 100%;
    min-height: 0;
    overflow-y: auto;
    padding-right: 4px;
  }
  .shell::-webkit-scrollbar {
    width: 6px;
  }
  .shell::-webkit-scrollbar-thumb {
    background: ${unsafeCSS(colors.textMuted)}66;
    border-radius: 3px;
  }
  .header,
  .card,
  .filters,
  form,
  .editor {
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgCard)};
    padding: ${unsafeCSS(spacing.md)};
  }
  .header,
  .row-head,
  .editor-head {
    display: flex;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.sm)};
    align-items: flex-start;
  }
  h1,
  h2,
  h3,
  p {
    margin: 0;
  }
  h1 {
    font-size: ${unsafeCSS(fonts.sizeLg)};
  }
  h2,
  h3 {
    font-size: ${unsafeCSS(fonts.sizeMd)};
    margin-bottom: ${unsafeCSS(spacing.sm)};
  }
  .muted,
  label,
  .meta {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .filters,
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
    gap: ${unsafeCSS(spacing.sm)};
    align-items: end;
  }
  .filters {
    align-items: start;
  }
  .field {
    display: grid;
    gap: 4px;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .full {
    grid-column: 1 / -1;
  }
  label {
    display: grid;
    gap: 4px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  input,
  select,
  textarea {
    border: 1px solid ${unsafeCSS(colors.textMuted)}33;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.textPrimary)};
    font: inherit;
    padding: 8px;
  }
  textarea {
    min-height: 120px;
    resize: vertical;
    line-height: 1.35;
  }
  textarea.idea {
    min-height: 220px;
  }
  textarea.body {
    min-height: 360px;
  }
  .body-view {
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.textPrimary)};
    font: inherit;
    line-height: 1.4;
    margin: 0;
    min-height: 240px;
    padding: ${unsafeCSS(spacing.md)};
    white-space: pre-wrap;
  }
  button {
    border: 1px solid ${unsafeCSS(colors.accent)}66;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.accent)}22;
    color: ${unsafeCSS(colors.textPrimary)};
    font: inherit;
    padding: 8px 10px;
    cursor: pointer;
  }
  button.secondary {
    border-color: ${unsafeCSS(colors.textMuted)}33;
    background: ${unsafeCSS(colors.bgSurface)};
  }
  button.danger {
    border-color: ${unsafeCSS(colors.statusFail)}66;
    background: ${unsafeCSS(colors.statusFail)}22;
  }
  button:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
  .rows {
    display: grid;
    gap: 4px;
    overflow-x: auto;
  }
  /* Column tracks come from --work-inventory-columns on the shared shell. */
  .row,
  .table-head,
  .work-inventory-head,
  .work-inventory-row {
    align-items: center;
    display: grid;
    gap: 8px;
    grid-template-columns: var(--work-inventory-columns);
  }
  .table-head button {
    background: transparent;
    border: 0;
    color: ${unsafeCSS(colors.textMuted)};
    cursor: pointer;
    font: inherit;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    padding: 2px 0;
    text-align: left;
  }
  .table-head button.active {
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .row {
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
    padding: 4px 8px;
    min-height: 28px;
    cursor: pointer;
  }
  .row .title {
    font-size: ${unsafeCSS(fonts.sizeSm)};
    font-weight: 500;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .row .item-ref {
    color: ${unsafeCSS(colors.textSecondary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    white-space: nowrap;
  }
  .updated-cell {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    white-space: nowrap;
  }
  .list-toolbar {
    display: flex;
    gap: 8px;
    margin-bottom: ${unsafeCSS(spacing.sm)};
  }
  .row.selected {
    border-color: ${unsafeCSS(colors.accent)}99;
  }
  .title {
    font-weight: 700;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .message {
    color: ${unsafeCSS(colors.statusOk)};
  }
  .error {
    color: ${unsafeCSS(colors.statusFail)};
  }
  .empty {
    color: ${unsafeCSS(colors.textMuted)};
    padding: ${unsafeCSS(spacing.md)};
  }
`;
