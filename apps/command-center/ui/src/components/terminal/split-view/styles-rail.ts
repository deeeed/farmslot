import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii } from '../../../styles/theme-tokens.js';
import { fastTooltipStyles } from '../../shared/fast-tooltip-styles.js';

import { RAIL_DEFAULT_WIDTH, RAIL_MIN_WIDTH, RAIL_STAGE_MIN_WIDTH } from './rail-layout.js';
import { splitViewDirectoryStyles } from './styles-rail-directory.js';

const accent = unsafeCSS(colors.accent);
const warn = unsafeCSS(colors.statusWarn);
const fail = unsafeCSS(colors.statusFail);
const muted = unsafeCSS(colors.textMuted);
const secondary = unsafeCSS(colors.textSecondary);
const primary = unsafeCSS(colors.textPrimary);
const surface = unsafeCSS(colors.bgSurface);
const card = unsafeCSS(colors.bgCard);
const cardHover = unsafeCSS(colors.bgCardHover);
const mono = unsafeCSS(fonts.mono);
const line = unsafeCSS('#1e1e36');
const lineStrong = unsafeCSS('#2a2a44');

/** Hover lifts and focus rings for everything clickable in the rail. */
const railControlStates = css`
  .rail-tab:hover,
  .rail-icon-btn:hover,
  .rail-pill:hover,
  .rail-select:hover,
  .rail-reveal:hover,
  .dir-action:hover,
  .dir-chevron:hover,
  .dir-group-head:hover,
  .rail-strip-alert:hover {
    color: ${primary};
    background: ${cardHover};
    border-color: ${accent}66;
  }
  .rail-tab:focus-visible,
  .rail-icon-btn:focus-visible,
  .rail-pill:focus-visible,
  .rail-select:focus-visible,
  .rail-search:focus-visible,
  .rail-reveal:focus-visible,
  .dir-row-main:focus-visible,
  .dir-action:focus-visible,
  .dir-chevron:focus-visible,
  .dir-group-head:focus-visible,
  .rail-strip-alert:focus-visible,
  .rail-splitter:focus-visible {
    outline: 2px solid ${accent};
    outline-offset: -2px;
  }
`;

const shellStyles = css`
  .sessions-shell {
    flex: 1;
    display: flex;
    min-height: 0;
    min-width: 0;
  }
  .sessions-shell[data-rail-dragging] {
    cursor: col-resize;
    user-select: none;
  }
  .sessions-stage {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
  }
  .sessions-rail {
    position: relative;
    z-index: 6;
    box-sizing: border-box;
    width: var(--rail-w, ${RAIL_DEFAULT_WIDTH}px);
    min-width: ${RAIL_MIN_WIDTH}px;
    max-width: calc(100% - ${RAIL_STAGE_MIN_WIDTH}px);
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    min-height: 0;
    background: ${surface};
    border-right: 1px solid ${line};
    font-family: ${mono};
    font-size: 12px;
    color: ${secondary};
  }
  .sessions-rail.collapsed {
    width: 34px;
    min-width: 34px;
    align-items: center;
    gap: 6px;
    padding: 6px 0;
  }
  .rail-splitter {
    flex-shrink: 0;
    position: relative;
    z-index: 2;
    width: 7px;
    /* Zero net layout width: the rail keeps its stored width and the stage its minimum. */
    margin: 0 -3px 0 -4px;
    cursor: col-resize;
    touch-action: none;
    transition: background 120ms;
  }
  .rail-splitter::after {
    content: '';
    position: absolute;
    top: 50%;
    left: 2px;
    width: 3px;
    height: 40px;
    transform: translateY(-50%);
    border-radius: 2px;
    background: ${lineStrong};
    opacity: 0;
    transition: opacity 120ms;
  }
  .rail-splitter:hover,
  .rail-splitter:focus-visible,
  .sessions-shell[data-rail-dragging] .rail-splitter {
    background: ${accent}55;
  }
  .rail-splitter:hover::after,
  .rail-splitter:focus-visible::after,
  .sessions-shell[data-rail-dragging] .rail-splitter::after {
    opacity: 1;
  }
  /* Only the focused tile shows its toolbars; outline it once there is more than one. */
  .grid:not(.expanded) .split-pane[data-pane-focused='true']:not(:only-child) {
    outline: 1px solid ${accent}77;
    outline-offset: -1px;
  }
`;

const controlStyles = css`
  .rail-tabs {
    position: relative;
    z-index: 8;
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 4px 6px 0;
    border-bottom: 1px solid ${line};
  }
  .rail-tab-group {
    display: flex;
    flex-wrap: wrap;
    flex: 1;
    min-width: 0;
    overflow: visible;
  }
  .rail-tab {
    border: 0;
    border-bottom: 2px solid transparent;
    background: transparent;
    color: ${secondary};
    padding: 5px 6px;
    font: inherit;
    font-size: 11px;
    white-space: nowrap;
    cursor: pointer;
  }
  .rail-tab.active {
    color: ${primary};
    border-bottom-color: ${accent};
    font-weight: 600;
  }
  .rail-icon-btn {
    flex-shrink: 0;
    width: 24px;
    height: 24px;
    border: 1px solid ${lineStrong};
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${card};
    color: ${secondary};
    cursor: pointer;
    font: inherit;
    line-height: 1;
  }
  .rail-controls {
    position: relative;
    z-index: 7;
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px;
    border-bottom: 1px solid ${line};
  }
  .rail-search-row,
  .rail-filter-row {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
    min-width: 0;
  }
  .rail-search {
    flex: 1 1 120px;
    min-width: 0;
    background: ${unsafeCSS(colors.bgInput)};
    color: ${primary};
    border: 1px solid ${lineStrong};
    border-radius: ${unsafeCSS(radii.sm)};
    padding: 5px 8px;
    font: inherit;
  }
  .rail-total {
    color: ${muted};
    font-size: 11px;
    white-space: nowrap;
  }
  .rail-select,
  .rail-pill {
    background: ${card};
    color: ${secondary};
    border: 1px solid ${lineStrong};
    border-radius: 999px;
    padding: 2px 8px;
    font: inherit;
    font-size: 11px;
    line-height: 1.5;
    cursor: pointer;
    white-space: nowrap;
  }
  .rail-select {
    border-radius: ${unsafeCSS(radii.sm)};
    max-width: 100%;
  }
  .rail-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .rail-pill.active {
    background: ${accent}22;
    color: ${primary};
    border-color: ${accent}88;
  }
  .rail-pill.state.needs-input.active {
    background: ${fail}22;
    border-color: ${fail}88;
  }
  .rail-pill.state.stalled.active {
    background: ${warn}1f;
    border-color: ${warn}88;
  }
  .rail-pill.error {
    color: ${warn};
    border-color: ${warn}66;
    cursor: help;
  }
  .rail-count {
    color: ${primary};
    font-weight: 600;
  }
  .rail-body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    padding: 6px 6px 28px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .rail-note,
  .rail-empty {
    color: ${muted};
    padding: 6px 4px;
    font-size: 11px;
  }
  .rail-reveal {
    margin-top: 6px;
    align-self: flex-start;
    border: 1px dashed ${lineStrong};
    border-radius: ${unsafeCSS(radii.sm)};
    background: transparent;
    color: ${secondary};
    font: inherit;
    font-size: 11px;
    padding: 3px 8px;
    cursor: pointer;
  }
  .rail-strip-count {
    min-width: 18px;
    padding: 1px 4px;
    border-radius: 999px;
    text-align: center;
    font-size: 10px;
    font-weight: 700;
    color: #fff;
    background: ${fail}cc;
  }
  .rail-strip-alert {
    width: 22px;
    height: 22px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid transparent;
    border-radius: ${unsafeCSS(radii.sm)};
    background: transparent;
    cursor: pointer;
  }
`;

export const splitViewRailStyles = [
  fastTooltipStyles,
  shellStyles,
  controlStyles,
  splitViewDirectoryStyles,
  railControlStates,
];
