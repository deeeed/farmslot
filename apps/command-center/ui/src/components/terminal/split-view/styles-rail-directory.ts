import { css, unsafeCSS } from 'lit';

import { colors, radii } from '../../../styles/theme-tokens.js';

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
    position: relative;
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
  .dir-row[data-session-tint] {
    background: color-mix(in srgb, var(--session-accent) 10%, transparent);
    box-shadow: inset 3px 0 0 var(--session-accent);
  }
  .dir-row:hover,
  .dir-row:focus-within {
    z-index: 10;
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
  .dir-row[data-session] .dir-row-meta {
    flex: 0 2 30%;
  }
  /* Row actions overlay the row end when it is hovered or holds focus. They stay in the tab
     order and keep a layout box while transparent, so a row whose main button is disabled
     still reaches its links by keyboard. */
  .dir-row-actions {
    position: absolute;
    top: 2px;
    right: 4px;
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding-left: 6px;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${cardHover};
    opacity: 0;
  }
  .dir-row:hover .dir-row-actions,
  .dir-row:focus-within .dir-row-actions {
    opacity: 1;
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
  observable-work-strip {
    flex: 1 1 100%;
    padding: 0 4px 3px 22px;
  }
  live-subagents {
    flex: 1 1 100%;
    padding: 0 4px 4px 22px;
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
  .dir-kind-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 18px;
    height: 18px;
    padding: 0;
    text-transform: none;
    letter-spacing: normal;
  }
  .dir-kind.chat {
    color: ${ok};
    border-color: ${ok}44;
  }
  .dir-kind.tmux {
    color: ${secondary};
    border-color: ${lineStrong};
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
  .dir-badge.multi-repo {
    color: ${accent};
    border-color: ${accent}66;
    background: ${accent}18;
  }
  .dir-badge.pr-stack {
    color: ${ok};
    border-color: ${ok}55;
    background: ${ok}14;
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
      position: static;
      background: transparent;
      opacity: 1;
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
    overflow: visible;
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
    border-radius: ${unsafeCSS(radii.md)} ${unsafeCSS(radii.md)} 0 0;
    background: ${card};
    color: ${primary};
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .dir-group-head[aria-expanded='false'] {
    border-bottom: 0;
    border-radius: ${unsafeCSS(radii.md)};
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
  .dir-flat .dir-row {
    flex-wrap: nowrap;
  }
  /* One line per session, and a second only while it runs subagents. */
  .dir-flat .dir-row:has(live-subagents) {
    flex-wrap: wrap;
  }
  .dir-flat .dir-row-main {
    padding: 2px;
  }
  /* Flat stays one line per session: the match cue sits inline and truncates. */
  .dir-flat .dir-row-cue {
    flex: 0 1 auto;
    max-width: 45%;
    padding: 0;
  }
  .dir-flat observable-work-strip {
    flex: 0 1 45%;
    padding: 0;
  }
  .dir-flat .dir-kind {
    width: 44px;
    text-align: center;
  }
  .dir-flat .dir-kind.dir-kind-icon {
    width: 18px;
  }

  .sessions-shell[data-rail-stacked='true'] {
    flex-direction: column;
  }
  [data-rail-stacked='true'] .sessions-rail {
    width: auto;
    min-width: 0;
    max-width: none;
    max-height: 45vh;
    border-right: 0;
    border-bottom: 1px solid ${line};
  }
  [data-rail-stacked='true'] .sessions-rail.collapsed {
    width: auto;
    min-width: 0;
    flex-direction: row;
    padding: 4px 8px;
  }
  [data-rail-stacked='true'] .rail-splitter {
    display: none;
  }
`;

/** Rows, the four directory layouts, and the stacked layout for a narrow container. */
export const splitViewDirectoryStyles = [rowStyles, layoutStyles];
