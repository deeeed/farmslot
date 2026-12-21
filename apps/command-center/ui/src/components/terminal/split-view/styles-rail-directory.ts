import { css, unsafeCSS } from 'lit';

import { colors, radii } from '../../../styles/theme-tokens.js';

import { RAIL_STACK_BREAKPOINT } from './rail-layout.js';

const accent = unsafeCSS(colors.accent);
const warn = unsafeCSS(colors.statusWarn);
const fail = unsafeCSS(colors.statusFail);
const ok = unsafeCSS(colors.statusOk);
const muted = unsafeCSS(colors.textMuted);
const secondary = unsafeCSS(colors.textSecondary);
const primary = unsafeCSS(colors.textPrimary);
const card = unsafeCSS(colors.bgCard);
const cardHover = unsafeCSS(colors.bgCardHover);
const line = unsafeCSS('#1e1e36');
const lineStrong = unsafeCSS('#2a2a44');

const rowStyles = css`
  .dir-view {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .dir-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0 4px;
    min-width: 0;
    padding: 0 4px;
    border: 1px solid transparent;
    border-radius: ${unsafeCSS(radii.md)};
    transition:
      background 90ms,
      border-color 90ms;
  }
  .dir-row:hover {
    background: ${cardHover};
  }
  .dir-row.tiled {
    background: ${accent}1a;
    border-color: ${accent}66;
  }
  .dir-row.pinned {
    border-color: ${lineStrong};
  }
  .dir-row.closed {
    opacity: 0.6;
  }
  .dir-row-main {
    flex: 1 1 0;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px 2px;
    border: 0;
    border-radius: ${unsafeCSS(radii.sm)};
    background: transparent;
    color: ${primary};
    font: inherit;
    text-align: left;
    text-decoration: none;
    cursor: pointer;
  }
  .dir-row-main:disabled {
    cursor: default;
  }
  .dir-row-title {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .dir-row-meta {
    flex: 0 1 auto;
    max-width: 40%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: ${muted};
    font-size: 11px;
  }
  .dir-row-actions {
    display: none;
    align-items: center;
    gap: 3px;
  }
  .dir-row:hover .dir-row-actions,
  .dir-row:focus-within .dir-row-actions {
    display: inline-flex;
  }
  .dir-row:hover .dir-row-meta,
  .dir-row:focus-within .dir-row-meta {
    display: none;
  }
  .dir-row-cue {
    flex-basis: 100%;
    padding: 0 0 3px 22px;
    color: ${muted};
    font-size: 11px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .dir-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    flex-shrink: 0;
    background: ${muted};
  }
  .dir-dot.running,
  .dir-dot.active-state {
    background: ${ok};
    box-shadow: 0 0 0 2px ${ok}22;
  }
  .dir-dot.needs-input {
    background: ${fail};
    box-shadow: 0 0 0 2px ${fail}33;
  }
  .dir-dot.stalled {
    background: ${warn};
  }
  .dir-kind,
  .dir-pill,
  .dir-rollup,
  .dir-count,
  .dir-badge {
    flex-shrink: 0;
    padding: 0 5px;
    border: 1px solid ${lineStrong};
    border-radius: ${unsafeCSS(radii.sm)};
    font-size: 10px;
    line-height: 1.5;
    white-space: nowrap;
    color: ${secondary};
  }
  .dir-kind {
    text-transform: uppercase;
    letter-spacing: 0.3px;
  }
  .dir-kind.chat {
    color: ${ok};
    border-color: ${ok}44;
  }
  .dir-kind.copilot,
  .dir-kind.run {
    color: ${accent};
    border-color: ${accent}55;
  }
  .dir-pill {
    max-width: 120px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .dir-rollup,
  .dir-count {
    border-radius: 999px;
  }
  .dir-rollup.attention,
  .dir-badge.needs-input {
    color: #ff8a8a;
    border-color: ${fail}66;
    background: ${fail}18;
  }
  .dir-badge.stalled {
    color: ${warn};
    border-color: ${warn}66;
    background: ${warn}14;
  }
  .dir-action {
    border: 1px solid ${lineStrong};
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${card};
    color: ${secondary};
    padding: 1px 6px;
    font: inherit;
    font-size: 11px;
    text-decoration: none;
    cursor: pointer;
  }
  .dir-action.pinned {
    color: ${warn};
  }
  .dir-action.danger {
    color: ${fail};
  }
  .dir-action:disabled {
    opacity: 0.5;
    cursor: default;
  }
  @media (hover: none) {
    .dir-row-actions {
      display: inline-flex;
    }
  }
`;

const layoutStyles = css`
  .dir-chevron {
    flex-shrink: 0;
    width: 16px;
    height: 16px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid transparent;
    border-radius: ${unsafeCSS(radii.sm)};
    background: transparent;
    color: ${muted};
    font-size: 10px;
    cursor: pointer;
  }
  .dir-chevron.spacer {
    cursor: default;
  }
  .dir-tree-children {
    display: flex;
    flex-direction: column;
    gap: 1px;
    margin-left: 11px;
    padding-left: 6px;
    border-left: 1px solid ${lineStrong};
  }
  .dir-group {
    border: 1px solid ${line};
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgBase)};
    margin-bottom: 6px;
    overflow: hidden;
  }
  .dir-group.unlinked {
    border-style: dashed;
  }
  .dir-group-head {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 5px 8px;
    border: 0;
    border-bottom: 1px solid ${line};
    background: ${card};
    color: ${primary};
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .dir-group-head[aria-expanded='false'] {
    border-bottom: 0;
  }
  .dir-group-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 600;
  }
  .dir-group.unlinked .dir-group-name {
    color: ${secondary};
    font-style: italic;
  }
  .dir-group-body {
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding: 3px;
  }
  .dir-flat {
    display: flex;
    flex-direction: column;
  }
  .dir-flat .dir-row {
    border-radius: 0;
    border-width: 0 0 1px;
    border-bottom-color: ${line};
  }
  .dir-flat .dir-row-main {
    padding: 2px;
  }
  .dir-flat .dir-kind {
    width: 44px;
    text-align: center;
  }

  @media (max-width: ${RAIL_STACK_BREAKPOINT}px) {
    .sessions-shell {
      flex-direction: column;
    }
    .sessions-rail {
      width: auto;
      min-width: 0;
      max-width: none;
      max-height: 45vh;
      border-right: 0;
      border-bottom: 1px solid ${line};
    }
    .sessions-rail.collapsed {
      width: auto;
      min-width: 0;
      flex-direction: row;
      padding: 4px 8px;
    }
    .rail-splitter {
      display: none;
    }
  }
`;

/** Rows, the four directory layouts, and the narrow-viewport stack. */
export const splitViewDirectoryStyles = [rowStyles, layoutStyles];
