import { colors, fonts, radii } from '../../styles/theme-tokens.js';

export function renderSlotViewIdeStyles(): string {
  return [frame, editors, panel, narrow].map((styles) => styles()).join('');
}

/** The activity bar, the right rail and the sidebar. */
function frame(): string {
  return `
      /* There before the slot is read, so what is below never moves. */
      slot-view .sv-preconditions {
        min-height: 17px;
      }
      slot-view .sv-ide [hidden] {
        display: none;
      }
      slot-view .sv-activity-bar,
      slot-view .sv-rail {
        display: flex;
        flex: 0 0 40px;
        flex-direction: column;
        align-items: center;
        gap: 2px;
        padding-top: 4px;
        background: ${colors.bgSidebar};
      }
      slot-view .sv-activity-bar {
        border-right: 1px solid ${colors.bgCard};
      }
      slot-view .sv-rail {
        border-left: 1px solid ${colors.bgCard};
      }
      slot-view .sv-activity-btn {
        position: relative;
        display: flex;
        align-items: center;
        justify-content: center;
        width: 34px;
        height: 34px;
        padding: 0;
        color: ${colors.textMuted};
        background: transparent;
        border: 0;
        border-radius: ${radii.sm};
        cursor: pointer;
      }
      slot-view .sv-activity-btn[aria-pressed='true'] {
        color: ${colors.textPrimary};
        background: ${colors.accent}22;
      }
      slot-view .sv-activity-badge,
      slot-view .sv-rail .sv-review-badge {
        position: absolute;
        top: 1px;
        right: 1px;
      }
      slot-view .sv-activity-badge {
        min-width: 14px;
        box-sizing: border-box;
        padding: 0 3px;
        color: #fff;
        background: ${colors.accentDim};
        border-radius: 7px;
        font: 600 9px/14px ${fonts.mono};
        text-align: center;
      }
      slot-view .sv-sidebar,
      slot-view .sv-ide-editors,
      slot-view .sv-ide-pane,
      slot-view .sv-panel,
      slot-view .sv-chat,
      slot-view .sv-streams,
      slot-view .sv-ide-body {
        display: flex;
        flex-direction: column;
        min-width: 0;
        min-height: 0;
        overflow: hidden;
      }
      slot-view .sv-sidebar {
        flex: 0 1 auto;
        min-width: 120px;
        background: ${colors.bgSurface};
      }
      slot-view .sv-sidebar-title {
        flex: none;
        padding: 8px 12px 6px;
        overflow: hidden;
        color: ${colors.textMuted};
        font: 600 ${fonts.sizeXs} ${fonts.mono};
        letter-spacing: 0.05em;
        text-overflow: ellipsis;
        text-transform: uppercase;
        white-space: nowrap;
      }
      slot-view .sv-ide-body {
        flex: 1 1 0;
        position: relative;
      }
`;
}

/** The editor's panes and the streams beside them. */
function editors(): string {
  return `
      slot-view .sv-ide-main,
      slot-view .sv-ide-stack,
      slot-view .sv-ide-center,
      slot-view .sv-ide-panes {
        display: flex;
        flex: 1 1 0;
        min-width: 0;
        min-height: 0;
      }
      slot-view .sv-ide-main,
      slot-view .sv-ide-stack {
        flex-direction: column;
      }
      /* The chat stays where it is in the page, so docking never mounts it again. In a column of its
         own it is laid out in one row with the activity bar, the sidebar, the editor and the rail. */
      slot-view .sv-ide-main:not([data-dock='bottom']) {
        display: contents;
      }
      slot-view .sv-ide-main[data-dock='left'] > .sv-chat {
        order: -2;
      }
      slot-view .sv-ide-main[data-dock='left'] > .sv-divider {
        order: -1;
      }
      slot-view .sv-ide-editors {
        flex: 1 1 0;
        min-width: 160px;
      }
      slot-view .sv-ide-pane {
        flex: 1 1 0;
        min-width: 60px;
      }
      /* What is beside the editor gives way first, down to these widths. */
      slot-view .sv-ide-main,
      slot-view .sv-ide-stack,
      slot-view .sv-ide-center {
        min-width: 160px;
      }
      slot-view .sv-ide-main:has(.sv-streams),
      slot-view .sv-ide-stack:has(.sv-streams),
      slot-view .sv-ide-center:has(> .sv-streams) {
        min-width: 285px;
      }
      slot-view .sv-new-file-error {
        flex: none;
        padding: 4px 12px;
        color: ${colors.statusFail};
        background: ${colors.bgCard};
        font: ${fonts.sizeXs} ${fonts.mono};
      }
      slot-view .sv-tab-row {
        display: flex;
        flex: none;
        align-items: stretch;
        min-width: 0;
        height: 31px;
        background: ${colors.bgSurface};
        border-bottom: 1px solid ${colors.bgCard};
      }
      slot-view .sv-ide-pane.focused > .sv-tab-row {
        border-bottom-color: ${colors.accent};
      }
      slot-view .sv-tab-row > tab-bar {
        flex: 0 1 auto;
        min-width: 0;
        border-bottom: 0;
        scrollbar-width: none;
      }
      slot-view .sv-tab-action,
      slot-view .sv-panel-tab,
      slot-view .sv-panel-control {
        flex: none;
        padding: 0 9px;
        color: ${colors.textMuted};
        background: transparent;
        border: 0;
        font: ${fonts.sizeXs} ${fonts.mono};
        white-space: nowrap;
        cursor: pointer;
      }
      slot-view .sv-tab-action[data-testid='slot-new-file-tab'] {
        font-size: 16px;
      }
      slot-view .sv-tab-action[data-testid='slot-split'] {
        margin-left: auto;
      }
      slot-view .sv-ide .sv-empty-editor {
        padding: 16px;
        line-height: 1.8;
        text-align: center;
      }
      slot-view .sv-streams {
        flex: 0 1 auto;
        min-width: 120px;
        background: ${colors.bgSurface};
      }
`;
}

/** The panel, the chat, the dividers, and how every button answers. */
function panel(): string {
  return `
      slot-view .sv-panel,
      slot-view .sv-chat {
        flex: 0 1 auto;
        background: ${colors.bgBase};
      }
      slot-view .sv-panel {
        min-height: 100px;
        max-height: 75%;
      }
      slot-view .sv-chat {
        min-width: 240px;
        max-width: 70%;
      }
      /* Docked below, the chat is under the tabs of the panel, which has no more than those. */
      slot-view .sv-panel.tabs-only {
        flex: none;
        height: auto !important;
        min-height: 0;
      }
      slot-view .sv-ide-main[data-dock='bottom'] > .sv-chat {
        min-width: 0;
        max-width: none;
        min-height: 69px;
        max-height: calc(75% - 31px);
      }
      slot-view .sv-chat-title {
        flex: 1;
        min-width: 0;
        padding: 0 10px;
        overflow: hidden;
        color: ${colors.textPrimary};
        font: ${fonts.sizeXs}/30px ${fonts.mono};
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      slot-view .sv-panel-bar {
        display: flex;
        flex: none;
        height: 31px;
        background: ${colors.bgSurface};
        border-bottom: 1px solid ${colors.bgCard};
      }
      slot-view .sv-panel-tabs {
        display: flex;
        flex: 1;
        min-width: 0;
        overflow-x: auto;
        scrollbar-width: none;
      }
      slot-view .sv-panel-tab {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        border-bottom: 2px solid transparent;
      }
      slot-view .sv-panel-tab[aria-selected='true'] {
        color: ${colors.textPrimary};
        border-bottom-color: ${colors.accent};
      }
      slot-view .sv-panel-controls {
        display: flex;
        border-left: 1px solid ${colors.bgCard};
      }
      slot-view .sv-panel-control {
        padding: 0 7px;
      }
      slot-view .sv-panel-control[aria-pressed='true'] {
        color: ${colors.textAccent};
      }
      slot-view .sv-activity-btn:hover,
      slot-view .sv-tab-action:hover,
      slot-view .sv-panel-tab:hover,
      slot-view .sv-panel-control:hover {
        color: ${colors.textPrimary};
        background: ${colors.bgCardHover};
      }
      slot-view .sv-activity-btn:focus-visible,
      slot-view .sv-tab-action:focus-visible,
      slot-view .sv-panel-tab:focus-visible,
      slot-view .sv-panel-control:focus-visible,
      slot-view .sv-divider:focus-visible {
        outline: 1px solid ${colors.accent};
        outline-offset: -1px;
      }
      slot-view .sv-divider {
        flex: 0 0 5px;
        background: ${colors.bgCard};
        cursor: col-resize;
        touch-action: none;
      }
      slot-view .sv-divider[data-size='bottom'] {
        cursor: row-resize;
      }
      slot-view .sv-divider:hover {
        background: ${colors.accent};
      }
`;
}

/**
 * Less room than every part needs. Tight: the chat, and one other part beside it. Narrow: one part
 * at a time, under one row of buttons.
 */
function narrow(): string {
  return `
      slot-view .sv-ide.tight .sv-ide-stack,
      slot-view .sv-ide.tight .sv-ide-center {
        min-width: 160px;
      }
      slot-view .sv-ide.tight .sv-streams,
      slot-view .sv-ide.tight .sv-ide-stack[hidden] ~ .sv-chat {
        flex: 1 1 0;
        width: auto !important;
        max-width: none;
      }
      slot-view .sv-ide.narrow {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        grid-template-rows: auto minmax(0, 1fr);
      }
      slot-view .sv-ide.narrow > .sv-activity-bar,
      slot-view .sv-ide.narrow > .sv-rail {
        flex-direction: row;
        grid-row: 1;
        padding: 2px 4px;
        border: 0;
        border-bottom: 1px solid ${colors.bgCard};
      }
      slot-view .sv-ide.narrow > .sv-rail {
        grid-column: 2;
      }
      slot-view .sv-ide.narrow .sv-activity-btn {
        width: 38px;
        height: 38px;
      }
      slot-view .sv-ide.narrow > .sv-sidebar,
      slot-view .sv-ide.narrow > .sv-ide-main {
        grid-row: 2;
        grid-column: 1 / -1;
      }
      slot-view .sv-ide.narrow .sv-ide-center,
      slot-view .sv-ide.narrow .sv-ide-stack,
      slot-view .sv-ide.narrow > .sv-ide-main {
        min-width: 0 !important;
      }
      slot-view .sv-ide.narrow[data-area='sidebar'] > .sv-ide-main {
        display: none;
      }
      slot-view .sv-ide.narrow .sv-sidebar,
      slot-view .sv-ide.narrow .sv-streams,
      slot-view .sv-ide.narrow .sv-chat,
      slot-view .sv-ide.narrow .sv-panel:not(.tabs-only) {
        flex: 1 1 0;
        width: auto !important;
        height: auto !important;
        max-width: none;
        max-height: none !important;
      }
      slot-view .sv-ide-stack:has(> .sv-ide-center[hidden]):has(> .tabs-only) {
        flex: none;
      }
      slot-view .sv-ide.narrow .sv-panel-dock,
      slot-view .sv-ide.narrow .sv-panel-control {
        display: none;
      }
`;
}
