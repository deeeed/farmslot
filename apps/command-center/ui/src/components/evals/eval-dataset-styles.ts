import { css, unsafeCSS } from 'lit';

import { colors, selectedItemDeclarations } from '../../styles/theme-tokens.js';
import { planningChoiceStyles } from '../shared/planning-controls.js';

import { armResourceStyles } from './eval-cockpit-arm-resources.js';
import { evalCockpitStyles } from './eval-cockpit-styles.js';

export const datasetStyles = [
  evalCockpitStyles,
  planningChoiceStyles,
  armResourceStyles,
  css`
    :host {
      height: auto;
      min-width: 0;
      font-size: 13px;
      line-height: 1.5;
      overflow-wrap: anywhere;
    }
    :host(:is(eval-dataset-view, eval-live-bakeoff)) {
      display: block;
      height: 100%;
    }
    .eval-cockpit {
      grid-template-columns: minmax(0, 1fr);
      grid-auto-rows: max-content;
    }
    .eval-cockpit > *,
    .eval-panel-head > *,
    .eval-hero > * {
      min-width: 0;
      max-width: 100%;
    }
    .eval-hero,
    .bar {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
    }
    .bar {
      justify-content: flex-start;
    }
    .eval-panel,
    .matrix {
      background: ${unsafeCSS(colors.bgSurface)};
      border: 1px solid ${unsafeCSS(colors.textMuted)}80;
      border-radius: 6px;
      padding: 12px;
    }
    .eval-button,
    select {
      font: inherit;
      font-size: 12px;
      max-width: 100%;
    }
    .choice-button {
      cursor: pointer;
      font: inherit;
      font-size: 12px;
      padding: 6px 8px;
    }
    :is(button, a, input, select):focus-visible {
      outline: 2px solid ${unsafeCSS(colors.accent)};
      outline-offset: 2px;
    }
    a:hover,
    input:hover,
    select:hover,
    button:hover {
      cursor: pointer;
      color: ${unsafeCSS(colors.textPrimary)};
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    button:hover,
    button[aria-pressed='true'],
    button[aria-expanded='true'] {
      border-color: ${unsafeCSS(colors.accentHover)};
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    a,
    .pin,
    .case {
      color: color-mix(in srgb, ${unsafeCSS(colors.accentHover)} 62%, white);
    }
    p,
    small,
    label,
    code {
      color: color-mix(in srgb, ${unsafeCSS(colors.textSecondary)} 78%, white);
      font-size: 12px;
    }
    small {
      display: block;
      margin: 5px 0;
    }
    h3 {
      margin: 12px 0 6px;
      font-size: 14px;
    }
    p {
      margin: 6px 0;
    }
    .cards {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(min(100%, 268px), 1fr));
      gap: 10px;
      margin: 8px 0;
    }
    .cards > * {
      min-width: 0;
    }
    .badge {
      display: inline-block;
      border-radius: 4px;
      padding: 2px 6px;
      font-size: 11px;
      color: ${unsafeCSS(colors.statusWarn)};
      background: ${unsafeCSS(colors.statusWarn)}14;
    }
    .matrix {
      padding: 0;
      overflow: auto;
      max-height: 68vh;
    }
    table {
      width: 100%;
      border-spacing: 0;
      text-align: left;
      font-size: 12px;
    }
    th,
    td {
      min-width: 176px;
      max-width: 320px;
      padding: 10px 12px;
      vertical-align: top;
      border-bottom: 1px solid ${unsafeCSS(colors.textMuted)}55;
      border-right: 1px solid ${unsafeCSS(colors.textMuted)}55;
    }
    thead th {
      position: sticky;
      top: 0;
      background: ${unsafeCSS(colors.bgCard)};
      z-index: 1;
    }
    .base {
      background: color-mix(
        in srgb,
        ${unsafeCSS(colors.accent)} 16%,
        ${unsafeCSS(colors.bgSurface)}
      );
    }
    .pin,
    .case {
      border: 0;
      background: transparent;
      text-align: left;
      cursor: pointer;
      font: inherit;
      font-weight: bold;
      font-size: 13px;
      padding: 4px 0;
      width: 100%;
      overflow-wrap: anywhere;
    }
    .pin span {
      display: block;
      font-size: 11px;
    }
    td > div + div {
      border-top: 1px solid ${unsafeCSS(colors.textMuted)};
      padding-top: 6px;
    }
    pre {
      white-space: pre-wrap;
      font: inherit;
      background: ${unsafeCSS(colors.bgInput)};
      padding: 10px;
      border-radius: 5px;
      overflow-wrap: anywhere;
    }
    .diff span {
      display: block;
      min-height: 1.5em;
    }
    .added {
      color: ${unsafeCSS(colors.statusOk)};
    }
    .removed,
    [role='alert'] {
      color: color-mix(in srgb, ${unsafeCSS(colors.statusFail)} 72%, white);
    }
    input[type='file'] {
      max-width: 100%;
      box-sizing: border-box;
    }
    @media (max-width: 640px) {
      .eval-cockpit {
        padding: 8px 8px 40px;
        scrollbar-gutter: auto;
      }
      .eval-hero {
        flex-direction: column;
        align-items: stretch;
      }
      .eval-button,
      .choice-button,
      select {
        min-height: 38px;
      }
      th,
      td {
        min-width: 136px;
        padding: 8px;
      }
      .cards {
        grid-template-columns: minmax(0, 1fr);
      }
    }
  `,
];

/** Every case of the open dataset, one press apart, and the wider detail its matrix needs. */
export const caseListStyles = css`
  :host {
    --eval-split-columns: minmax(300px, 1fr) minmax(0, 2fr);
  }
  .case-list {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    max-height: 128px;
    overflow-y: auto;
    padding: 3px;
  }
  .case-list button[aria-current='true'] {
    ${unsafeCSS(selectedItemDeclarations)}
  }
`;
