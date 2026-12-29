import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

export const dispatchQueuePanelStyles = css`
  :host {
    display: block;
    font-family: ${unsafeCSS(fonts.mono)};
  }
  .queue-shell {
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgCard)};
    padding: ${unsafeCSS(spacing.md)};
  }
  .queue-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.sm)};
    margin-bottom: ${unsafeCSS(spacing.sm)};
  }
  .title {
    color: ${unsafeCSS(colors.textPrimary)};
    font-weight: 700;
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }
  .count {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .empty,
  .error {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    padding: ${unsafeCSS(spacing.sm)} 0;
  }
  .error {
    color: ${unsafeCSS(colors.statusFail)};
  }
  .queue-head .title {
    margin-right: auto;
  }
  .summary {
    display: grid;
    gap: 6px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .summary strong {
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .engine-count {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: ${unsafeCSS(colors.textMuted)};
  }
  .summary-next {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .summary-next > .meta,
  .summary-next > button {
    flex-shrink: 0;
  }
  .rows {
    display: grid;
    gap: 6px;
  }
  .row {
    display: grid;
    grid-template-columns: 32px minmax(170px, 1fr) minmax(150px, 250px) 58px 46px 42px;
    align-items: center;
    gap: 8px;
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
    padding: 8px;
    cursor: pointer;
  }
  .row:hover {
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  button:focus-visible,
  input:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accent)};
    outline-offset: 1px;
  }
  :host([compact]) .row {
    grid-template-columns: 28px minmax(130px, 1fr) 58px 46px 42px;
  }
  .row.dragging {
    border-color: ${unsafeCSS(colors.accent)};
    opacity: 0.7;
  }
  .handle {
    color: ${unsafeCSS(colors.textMuted)};
    cursor: grab;
    user-select: none;
    text-align: center;
    font-size: 16px;
  }
  .main {
    min-width: 0;
    display: grid;
    gap: 3px;
  }
  .label {
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .meta {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .meta.graph,
  .meta.starting {
    color: ${unsafeCSS(colors.accent)};
  }
  .meta.warn {
    color: ${unsafeCSS(colors.statusWarn)};
  }
  /* As the project pill of a Runs row. */
  .project-pill {
    box-sizing: border-box;
    border: 1px solid color-mix(in srgb, var(--project-color) 55%, transparent);
    border-radius: 4px;
    background: color-mix(in srgb, var(--project-color) 12%, transparent);
    color: var(--project-color);
    font-size: 10px;
    font-weight: 700;
    line-height: 1.25;
    overflow: hidden;
    padding: 2px 5px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  input {
    width: 100%;
    box-sizing: border-box;
    border: 1px solid ${unsafeCSS(colors.textMuted)}33;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgBase)};
    color: ${unsafeCSS(colors.textPrimary)};
    padding: 5px 6px;
    font: inherit;
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .priority {
    max-width: 58px;
  }
  .slot-control {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    min-width: 0;
  }
  .picker {
    grid-column: 2 / -1;
    display: grid;
    gap: 8px;
    border: 1px solid ${unsafeCSS(colors.accent)}33;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgBase)};
    padding: 8px;
    cursor: default;
  }
  .picker-actions {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
  }
  .slot-list {
    display: grid;
    gap: 4px;
    max-height: 220px;
    overflow: auto;
  }
  .slot-choice {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: 8px;
    align-items: start;
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.sm)};
    padding: 7px 8px;
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    text-transform: none;
    letter-spacing: 0;
  }
  .slot-choice.disabled {
    opacity: 0.55;
  }
  .slot-choice input {
    width: auto;
    margin-top: 2px;
  }
  .slot-name {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .slot-meta {
    color: ${unsafeCSS(colors.textMuted)};
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    margin-top: 2px;
  }
  button {
    border: 1px solid ${unsafeCSS(colors.textMuted)}33;
    border-radius: ${unsafeCSS(radii.sm)};
    background: transparent;
    color: ${unsafeCSS(colors.textMuted)};
    padding: 5px 7px;
    font: inherit;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    cursor: pointer;
  }
  button:hover {
    color: ${unsafeCSS(colors.textPrimary)};
    border-color: ${unsafeCSS(colors.textMuted)}66;
  }
  button:disabled,
  input:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  /* The name takes the first line, its controls the second. */
  @media (max-width: 760px) {
    .row,
    :host([compact]) .row {
      grid-template-columns: 24px minmax(0, 1fr) 58px 46px 42px;
    }
    .main,
    .slot-control {
      grid-column: 2 / -1;
    }
    .priority {
      grid-column: 3;
    }
  }
`;
