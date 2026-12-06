import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../../styles/theme-tokens.js';

export const backlogBaseStyles = css`
  :host {
    box-sizing: border-box;
    display: block;
    height: 100%;
    min-height: 0;
    overflow: hidden;
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
    padding: ${unsafeCSS(spacing.md)};
  }
  .shell {
    display: flex;
    flex-direction: column;
    gap: ${unsafeCSS(spacing.sm)};
    height: 100%;
    min-height: 0;
    overflow: hidden;
  }
  .scroll-column {
    min-height: 0;
    overflow-y: auto;
    padding-right: 4px;
  }
  .scroll-column::-webkit-scrollbar {
    width: 6px;
  }
  .scroll-column::-webkit-scrollbar-thumb {
    background: ${unsafeCSS(colors.textMuted)}66;
    border-radius: 3px;
  }
  .header,
  .card,
  .filters,
  form {
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgCard)};
    padding: ${unsafeCSS(spacing.md)};
  }
  .header {
    display: flex;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.sm)};
    align-items: center;
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
  }
  .header-compact {
    align-items: baseline;
    display: flex;
    flex-shrink: 0;
    flex-wrap: wrap;
    gap: ${unsafeCSS(spacing.sm)};
  }
  .header-compact h1 {
    font-size: ${unsafeCSS(fonts.sizeMd)};
  }
  .header-compact .muted {
    font-size: ${unsafeCSS(fonts.sizeXs)};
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
  h2 {
    font-size: ${unsafeCSS(fonts.sizeMd)};
    margin-bottom: ${unsafeCSS(spacing.sm)};
  }
  .muted,
  label,
  .meta {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .filter-toolbar {
    background: ${unsafeCSS(colors.bgCard)};
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.md)};
    display: grid;
    flex-shrink: 0;
    gap: ${unsafeCSS(spacing.sm)};
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    position: sticky;
    top: 0;
    z-index: 2;
  }
  .filter-toolbar-top {
    align-items: center;
    display: flex;
    flex-wrap: wrap;
    gap: ${unsafeCSS(spacing.sm)};
    justify-content: space-between;
  }
  .filter-toolbar-actions {
    align-items: center;
    display: flex;
    flex-wrap: wrap;
    gap: ${unsafeCSS(spacing.sm)};
  }
  .filter-groups {
    align-items: center;
    display: flex;
    flex-wrap: wrap;
    gap: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.lg)};
    min-width: 0;
  }
  .filter-group {
    align-items: center;
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    min-width: 0;
  }
  .filter-group .field-label {
    flex-shrink: 0;
  }
  .filter-count {
    color: ${unsafeCSS(colors.textMuted)};
    flex-shrink: 0;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    margin-left: auto;
    white-space: nowrap;
  }
  label {
    display: grid;
    gap: 4px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .field-label {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .slot-picker-field {
    display: grid;
    gap: 4px;
  }
  .form-section {
    border-top: 1px solid ${unsafeCSS(colors.textMuted)}22;
    display: grid;
    gap: ${unsafeCSS(spacing.md)};
    margin-top: ${unsafeCSS(spacing.md)};
    padding-top: ${unsafeCSS(spacing.md)};
  }
  .slot-picker-summary {
    border: 1px solid ${unsafeCSS(colors.textMuted)}33;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
    padding: 8px;
    display: flex;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.sm)};
    align-items: center;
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
    min-height: 70px;
    resize: vertical;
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
  button.primary-action {
    border-color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.bgBase)};
    font-weight: 800;
    box-shadow: 0 0 0 1px ${unsafeCSS(colors.accent)}33;
  }
  button.primary-action:hover:not(:disabled) {
    filter: brightness(1.08);
  }
  button:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
  .rows {
    display: grid;
    gap: 2px;
    padding: 4px;
  }
  .launch-plan {
    border: 1px solid ${unsafeCSS(colors.accent)}33;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgSurface)};
    padding: ${unsafeCSS(spacing.sm)};
    display: grid;
    gap: ${unsafeCSS(spacing.sm)};
    margin-top: 0;
  }
  .dispatch-config-summary {
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgSurface)};
    display: grid;
    gap: ${unsafeCSS(spacing.sm)};
    margin-top: 0;
    padding: ${unsafeCSS(spacing.sm)};
  }
  .dispatch-config-head {
    align-items: center;
    display: flex;
    flex-wrap: wrap;
    gap: ${unsafeCSS(spacing.sm)};
    justify-content: space-between;
  }
  .dispatch-chip-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .dispatch-chip {
    align-items: center;
    background: transparent;
    border: 1px solid ${unsafeCSS(colors.textMuted)}44;
    border-radius: ${unsafeCSS(radii.sm)};
    color: ${unsafeCSS(colors.textSecondary)};
    display: inline-flex;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    gap: 5px;
    line-height: 1.25;
    min-height: 20px;
    padding: 2px 7px;
    white-space: nowrap;
  }
  .dispatch-chip::before {
    background: currentColor;
    border-radius: 50%;
    content: '';
    flex: 0 0 6px;
    height: 6px;
    width: 6px;
  }
  .dispatch-chip.positive {
    background: ${unsafeCSS(colors.statusOk)}11;
    border-color: ${unsafeCSS(colors.statusOk)}66;
    color: ${unsafeCSS(colors.statusOk)};
  }
  .dispatch-chip.warn {
    background: ${unsafeCSS(colors.statusWarn)}11;
    border-color: ${unsafeCSS(colors.statusWarn)}66;
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .dispatch-chip.accent {
    background: ${unsafeCSS(colors.accent)}11;
    border-color: ${unsafeCSS(colors.accent)}66;
    color: ${unsafeCSS(colors.accent)};
  }
`;
