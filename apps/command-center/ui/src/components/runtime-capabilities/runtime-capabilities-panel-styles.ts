import { css, unsafeCSS } from 'lit';

import { colors } from '../../styles/theme-tokens.js';

export const runtimeCapabilitiesPanelStyles = css`
  :host {
    display: block;
    color: var(--color-text-primary, #e7e9ee);
  }
  section {
    margin: 8px 12px 12px;
    border: 1px solid var(--color-border, #303640);
    border-radius: 8px;
    background: var(--color-bg-secondary, #171b22);
    overflow: hidden;
  }
  header {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    padding: 12px;
    border-bottom: 1px solid var(--color-border, #303640);
  }
  h3 {
    margin: 0;
    font-size: 13px;
  }
  p {
    margin: 3px 0 0;
    color: var(--color-text-muted, #8f98a6);
    font-size: 11px;
  }
  button {
    border: 1px solid var(--color-border, #394150);
    border-radius: 5px;
    background: var(--color-bg-card, #202630);
    color: inherit;
    cursor: pointer;
    font-size: 11px;
  }
  button:disabled {
    cursor: wait;
    opacity: 0.6;
  }
  .refresh {
    align-self: center;
    padding: 5px 8px;
  }
  .list {
    display: grid;
    gap: 8px;
    padding: 10px;
  }
  article {
    padding: 10px;
    border: 1px solid var(--color-border, #303640);
    border-radius: 6px;
    background: var(--color-bg-card, #1d222b);
  }
  .summary {
    display: flex;
    justify-content: space-between;
    gap: 12px;
  }
  strong,
  code {
    display: block;
  }
  strong {
    font-size: 12px;
  }
  code {
    margin-top: 2px;
    color: var(--color-text-muted, #8f98a6);
    font-size: 10px;
  }
  .badges {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 4px;
  }
  .badge {
    align-self: flex-start;
    padding: 2px 6px;
    border-radius: 999px;
    background: #303845;
    color: #d9dee7;
    font-size: 9px;
    font-weight: 700;
    text-transform: uppercase;
  }
  .planned {
    background: #163b66;
    color: #83c5ff;
  }
  .cost {
    background: #4b2d16;
    color: #ffc17b;
  }
  .queued {
    background: #4c3b12;
    color: #ffe08a;
  }
  .details {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 4px 12px;
    margin-top: 9px;
    color: var(--color-text-secondary, #b5bdc9);
    font-size: 10px;
  }
  .details b,
  .effects b {
    color: var(--color-text-primary, #e7e9ee);
  }
  .queue {
    grid-column: 1 / -1;
  }
  .effects {
    margin-top: 8px;
    color: var(--color-text-muted, #8f98a6);
    font-size: 10px;
  }
  ul {
    margin: 3px 0 0;
    padding-left: 16px;
  }
  .warm-note {
    margin-top: 8px;
    padding: 6px 8px;
    border-radius: 4px;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.statusWarn)};
    font-size: 10px;
    line-height: 1.45;
  }
  .recovery {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 8px;
  }
  .recovery button {
    padding: 5px 8px;
  }
  .observed {
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.statusOk)};
  }
  .release {
    border-color: #74443e;
    color: #ffaaa0;
  }
  .error,
  .empty {
    margin: 10px;
    padding: 8px;
    border-radius: 5px;
    color: var(--color-text-muted, #8f98a6);
    font-size: 11px;
  }
  .error {
    background: #4d2020;
    color: #ffb0aa;
  }
`;
