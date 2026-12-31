import { css, unsafeCSS } from 'lit';

import { colors, radii } from '../../styles/theme-tokens.js';

/** The `#import` form, the review of a plan and its progress. */
export const projectImportStyles = css`
  .page {
    max-width: 900px;
    margin: 0 auto;
    padding: 16px clamp(12px, 3vw, 32px) 48px;
  }
  h2 {
    margin: 0 0 8px;
    font-size: 1.1rem;
    overflow-wrap: anywhere;
  }
  h3 {
    margin: 0 0 6px;
    font-size: 0.9rem;
  }
  p {
    margin: 0 0 10px;
    max-width: 72ch;
  }
  section {
    margin: 18px 0;
  }
  ul,
  ol {
    margin: 0;
    padding-left: 18px;
    overflow-wrap: anywhere;
  }
  .field {
    display: block;
    margin: 0 0 12px;
  }
  .field > span {
    display: block;
    margin-bottom: 4px;
  }
  input:not([type='checkbox']) {
    width: 100%;
    max-width: 640px;
    padding: 7px 9px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgCard)};
    color: inherit;
    font: inherit;
  }
  .tick {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    margin: 8px 0;
    max-width: 72ch;
    overflow-wrap: anywhere;
    cursor: pointer;
  }
  .tick > span {
    min-width: 0;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 12px;
    margin: 16px 0;
  }
  .box {
    padding: 12px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.md)};
    overflow-wrap: anywhere;
  }
  .box.bad {
    border-color: ${unsafeCSS(colors.statusFail)};
  }
  .box.good {
    border-color: ${unsafeCSS(colors.statusOk)};
  }
  .file {
    margin: 8px 0;
    overflow-wrap: anywhere;
  }
  summary {
    padding: 3px 0;
    cursor: pointer;
  }
  pre {
    max-height: 360px;
    margin: 6px 0;
    padding: 8px;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgCard)};
    font: inherit;
    overflow: auto;
  }
  .diff > span {
    display: block;
  }
  pre .added {
    color: ${unsafeCSS(colors.statusOk)};
  }
  pre .removed {
    color: ${unsafeCSS(colors.statusFail)};
  }
  .steps {
    padding: 0;
    list-style: none;
  }
  .steps li {
    display: flex;
    align-items: baseline;
    gap: 8px;
    padding: 3px 0;
  }
  .steps li > div {
    min-width: 0;
  }
`;
