import { css, unsafeCSS } from 'lit';

import { colors } from '../../styles/theme-tokens.js';

export const dropChangesStyles = css`
  .lines {
    flex: 1;
    min-height: 0;
    overflow: auto;
    margin: 0;
    padding: 8px 0;
    line-height: 1.5;
  }
  .line {
    display: grid;
    grid-template-columns: 5ch 5ch 2ch minmax(0, 1fr);
    gap: 0 8px;
    padding: 0 16px 0 8px;
  }
  .line[data-kind='add'] {
    background: ${unsafeCSS(colors.statusOk)}1a;
  }
  .line[data-kind='remove'] {
    background: ${unsafeCSS(colors.statusFail)}1f;
  }
  .line[data-kind='note'] {
    font-style: italic;
  }
  .number {
    text-align: right;
    user-select: none;
    color: ${unsafeCSS(colors.textMuted)};
  }
  .text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    unicode-bidi: isolate;
  }
  .added {
    color: ${unsafeCSS(colors.statusOk)};
  }
  .removed {
    color: ${unsafeCSS(colors.statusFail)};
  }
`;
