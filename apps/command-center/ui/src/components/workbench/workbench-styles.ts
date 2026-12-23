import { colors, fonts } from '../../styles/theme-tokens.js';

/** One stylesheet for light and shadow DOM hosts. */
export const workbenchStyles = `
  .wb-layout {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    position: relative;
    overflow: hidden;
  }
  .wb-layout[data-position='top'] {
    flex-direction: column-reverse;
  }
  .wb-main {
    display: flex;
    flex-direction: column;
    flex: calc(1 - var(--wb-share)) 1 0;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
  }
  .wb-layout[data-position='closed'] > .wb-main {
    flex: 1 1 0;
  }
  .wb-layout.expanded > .wb-main {
    display: none;
  }
  /* Alone, a share below one would leave the rest of the row empty. */
  .wb-layout.expanded > .wb-dock {
    flex-grow: 1;
  }
  .wb-dock {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
    flex: var(--wb-share) 1 0;
    min-width: 0;
    min-height: 0;
    position: relative;
    overflow: hidden;
    background: ${colors.bgSurface};
  }
  .wb-dock[hidden],
  .wb-body[hidden] {
    display: none;
  }
  .wb-layout[data-position='split'] > .wb-dock {
    /* fr is no unit calc() can multiply, so the host writes both. */
    grid-template-rows: auto minmax(0, var(--wb-first)) auto auto minmax(0, var(--wb-second));
  }
  .wb-bar {
    display: flex;
    align-items: stretch;
    grid-row: 1;
    min-width: 0;
    height: 30px;
    background: ${colors.bgSurface};
    border-bottom: 1px solid ${colors.bgCard};
    font-family: ${fonts.mono};
    font-size: ${fonts.sizeSm};
  }
  .wb-bar[data-pane='1'] {
    grid-row: 4;
  }
  .wb-bar.focused {
    border-bottom-color: ${colors.accent};
  }
  .wb-tabs {
    display: flex;
    flex: 1;
    min-width: 0;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .wb-tab {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    border-bottom: 2px solid transparent;
  }
  .wb-tab.active {
    border-bottom-color: ${colors.accent};
  }
  .wb-tab-label,
  .wb-tab-close,
  .wb-control {
    height: 100%;
    padding: 0 8px;
    color: ${colors.textSecondary};
    background: transparent;
    border: 0;
    font: inherit;
    white-space: nowrap;
    cursor: pointer;
  }
  .wb-tab-label {
    max-width: 260px;
    padding-right: 4px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .wb-tab-close {
    padding: 0 6px;
    color: ${colors.textMuted};
  }
  .wb-tab.active .wb-tab-label,
  .wb-control[aria-pressed='true'] {
    color: ${colors.textPrimary};
  }
  .wb-tab.preview .wb-tab-label {
    font-style: italic;
  }
  .wb-tab-kind {
    margin-left: 6px;
    color: ${colors.textMuted};
    font-size: ${fonts.sizeXs};
  }
  .wb-tab-label:hover,
  .wb-tab-close:hover,
  .wb-control:hover {
    color: ${colors.textPrimary};
    background: ${colors.bgCardHover};
  }
  .wb-tab-label:focus-visible,
  .wb-tab-close:focus-visible,
  .wb-control:focus-visible,
  .wb-divider:focus-visible {
    outline: 1px solid ${colors.accent};
    outline-offset: -1px;
  }
  .wb-controls {
    display: flex;
    flex-shrink: 0;
    border-left: 1px solid ${colors.bgCard};
  }
  .wb-body {
    display: flex;
    flex-direction: column;
    grid-row: 2;
    grid-column: 1;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    position: relative;
  }
  .wb-body > :only-child {
    flex: 1 1 auto;
    min-height: 0;
  }
  .wb-body[data-pane='1'] {
    grid-row: 5;
  }
  .wb-empty {
    grid-row: 5;
    margin: 0;
    padding: 16px;
    color: ${colors.textMuted};
    font: ${fonts.sizeSm} ${fonts.mono};
  }
  .wb-cover {
    display: flex;
    flex-direction: column;
    position: absolute;
    inset: 0;
    z-index: 2;
    background: ${colors.bgSurface};
  }
  .wb-divider {
    flex: 0 0 5px;
    background: ${colors.bgCard};
    cursor: col-resize;
    touch-action: none;
  }
  .wb-divider[data-kind='top'] {
    cursor: row-resize;
  }
  .wb-divider[data-kind='split'] {
    grid-row: 3;
    height: 5px;
    cursor: row-resize;
  }
  .wb-divider:hover,
  .wb-divider.dragging {
    background: ${colors.accent};
  }
  @media (max-width: 1000px) {
    .wb-layout:not([data-position='closed']) > .wb-main,
    .wb-layout > .wb-divider {
      display: none;
    }
    .wb-layout > .wb-dock {
      flex-grow: 1;
    }
    .wb-tab-label,
    .wb-tab-close,
    .wb-control {
      min-width: 36px;
    }
    .wb-bar {
      height: 40px;
    }
    /* The workbench covers the main column here, wherever it would sit beside it. */
    .wb-dock-choice {
      display: none;
    }
  }
`;
