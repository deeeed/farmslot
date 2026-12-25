import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii } from '../../styles/theme-tokens.js';

/** The look of a run's step inspector, in a drawer beside the conversation. */
export const workInspectorStyles = css`
  :host {
    position: absolute;
    inset: 0 0 0 auto;
    z-index: 25;
    display: flex;
    flex-direction: column;
    box-sizing: border-box;
    width: min(410px, 100%);
    border-left: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: 12px;
    line-height: 1.45;
  }
  header {
    flex: none;
    display: grid;
    gap: 6px;
    padding: 10px 12px;
    border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 8px;
    min-width: 0;
  }
  h2,
  h3 {
    margin: 0;
    font-size: 13px;
  }
  h2 {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  h3 {
    font-size: 11px;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  button,
  .open {
    flex: none;
    min-height: 24px;
    padding: 2px 8px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textPrimary)};
    font: inherit;
    cursor: pointer;
  }
  .open {
    display: inline-flex;
    align-items: center;
    box-sizing: border-box;
    text-decoration: none;
  }
  :is(button, .open):hover {
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  :is(button, a):focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accentHover)};
    outline-offset: -2px;
  }
  a {
    overflow-wrap: anywhere;
  }
  a:not(.open) {
    color: ${unsafeCSS(colors.accentHover)};
  }
  a:not(.open):hover {
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .pill {
    flex: none;
    padding: 0 6px;
    border: 1px solid currentColor;
    border-radius: 4px;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 10px;
    font-weight: 600;
    line-height: 16px;
  }
  .muted,
  [data-tone='muted'] {
    color: ${unsafeCSS(colors.textSecondary)};
  }
  [data-tone='ok'] {
    color: ${unsafeCSS(colors.statusOk)};
  }
  [data-tone='warn'] {
    color: ${unsafeCSS(colors.statusWarn)};
  }
  [data-tone='fail'] {
    color: ${unsafeCSS(colors.statusFail)};
  }
  [data-tone='accent'] {
    color: ${unsafeCSS(colors.accentHover)};
  }
  .segments {
    display: flex;
    gap: 3px;
    height: 6px;
  }
  .segments span {
    flex: 1;
    border-radius: 3px;
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .segments [data-tone]:not([data-tone='muted']) {
    background: currentColor;
  }
  .history {
    flex: none;
    display: grid;
    gap: 4px;
    /* A long history scrolls in place, so the tabs below it stay in reach. */
    max-height: 124px;
    padding: 8px 12px;
    overflow-y: auto;
    border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
  }
  .history button {
    display: flex;
    align-items: baseline;
    gap: 8px;
    text-align: start;
  }
  .history button[aria-pressed='true'] {
    border-color: ${unsafeCSS(colors.accent)};
  }
  .history-title {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ask {
    display: grid;
    gap: 6px;
    padding: 8px 10px;
    border: 1px solid ${unsafeCSS(colors.statusWarn)};
    border-radius: ${unsafeCSS(radii.md)};
    overflow-wrap: anywhere;
    /* The longest question scrolls in place, so the tabs below it stay in reach. */
    max-height: 32vh;
    overflow-y: auto;
  }
  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .options {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .options li {
    padding: 1px 6px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: 4px;
  }
  .options [data-chosen] {
    border-color: ${unsafeCSS(colors.statusOk)};
  }
  [role='tablist'] {
    flex: none;
    display: flex;
    overflow-x: auto;
    scrollbar-width: none;
    border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
  }
  [role='tab'] {
    flex: 1 1 auto;
    min-height: 32px;
    padding: 4px;
    font-size: 11px;
    border: 0;
    border-bottom: 2px solid transparent;
    border-radius: 0;
    background: none;
    color: ${unsafeCSS(colors.textSecondary)};
    white-space: nowrap;
  }
  [role='tab'][aria-selected='true'] {
    border-bottom-color: ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  [role='tabpanel'] {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-height: 0;
    padding: 10px 12px 16px;
    overflow-y: auto;
  }
  .card {
    display: grid;
    gap: 6px;
    padding: 8px 10px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgCard)};
    overflow-wrap: anywhere;
  }
  .step {
    padding: 0;
    gap: 0;
  }
  .step[data-status='in_progress'] {
    border-color: ${unsafeCSS(colors.accent)};
  }
  .step-head {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    width: 100%;
    min-height: 40px;
    padding: 6px 10px;
    border: 0;
    background: none;
    text-align: start;
  }
  .step-head > :nth-child(2),
  .fact > :first-child {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .step-head[disabled] {
    color: inherit;
    cursor: default;
  }
  .step-head small {
    display: block;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .step-body {
    display: grid;
    gap: 8px;
    padding: 0 10px 10px 28px;
  }
  .fact {
    display: flex;
    gap: 8px;
  }
  .fact > :last-child {
    text-align: end;
  }
  .evidence {
    padding: 4px 0 6px 10px;
    border-left: 2px solid ${unsafeCSS(colors.bgCardHover)};
  }
  .mono,
  pre {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 11px;
  }
  pre {
    max-height: 320px;
    margin: 0;
    padding: 8px;
    overflow: auto;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgBase)};
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  img {
    max-width: 100%;
    border-radius: ${unsafeCSS(radii.md)};
  }
  .bar {
    height: 6px;
    overflow: hidden;
    border-radius: 3px;
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .bar div {
    height: 100%;
    background: currentColor;
  }
  .bar.diff {
    background: ${unsafeCSS(colors.statusFail)};
  }
  .tiles {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 6px;
  }
  .tiles .card {
    gap: 0;
    font-size: 11px;
  }
  .tiles strong {
    font-size: 14px;
    font-variant-numeric: tabular-nums;
  }
`;
