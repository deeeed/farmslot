import { colors, fonts, spacing } from '../../styles/theme-tokens.js';

export function renderSlotViewShellStyles(): string {
  return `
      slot-view {
        display: flex;
        flex-direction: column;
        height: 100%;
        background: ${colors.bgBase};
        color: ${colors.textPrimary};
        font-family: ${fonts.mono};
      }

      slot-view .sv-preconditions {
        flex: none;
        overflow-x: auto;
        overflow-y: hidden;
        scrollbar-width: none;
      }
      slot-view .sv-preconditions::-webkit-scrollbar {
        display: none;
      }
      slot-view .sv-preconditions > div {
        min-width: max-content;
        white-space: nowrap;
      }

      /* --- Header --- */
      slot-view .sv-header {
        display: flex;
        align-items: center;
        gap: ${spacing.lg};
        padding: ${spacing.sm} ${spacing.xl};
        background: ${colors.bgSurface};
        border-bottom: 1px solid #1e1e36;
        flex-shrink: 0;
        height: 38px;
        box-sizing: border-box;
        overflow-x: auto;
        scrollbar-width: none;
      }
      slot-view .sv-header > * {
        flex-shrink: 0;
      }
      slot-view .sv-header::-webkit-scrollbar {
        display: none;
      }
      slot-view .sv-back-btn {
        background: none;
        border: none;
        color: ${colors.textSecondary};
        cursor: pointer;
        font-family: ${fonts.mono};
        font-size: ${fonts.sizeMd};
        padding: ${spacing.sm};
      }
      slot-view .sv-back-btn:hover {
        color: ${colors.textPrimary};
      }
      slot-view .sv-slot-title {
        font-size: ${fonts.sizeLg};
        font-weight: 600;
      }
      slot-view .sv-slot-switcher {
        display: inline-flex;
        align-items: stretch;
        gap: 1px;
        min-width: 260px;
        max-width: 440px;
      }
      slot-view .sv-lifecycle-badge {
        font-size: ${fonts.sizeXs};
        padding: 2px 8px;
        border-radius: 3px;
        text-transform: uppercase;
        letter-spacing: 0.5px;
        font-weight: 600;
      }
      slot-view .sv-header-right {
        display: flex;
        align-items: center;
        gap: ${spacing.sm};
        margin-left: auto;
      }
      slot-view .sv-slot-actions {
        display: flex;
        align-items: center;
        gap: 4px;
        flex: 0 0 auto;
      }
      slot-view .sv-editor-group {
        display: flex;
      }

      /* --- Body (main column, workbench) --- */
      slot-view .sv-body {
        display: flex;
        flex: 1;
        min-height: 0;
        overflow: hidden;
        position: relative;
      }

      /* --- Explorer filter bar --- */
      slot-view .sv-explorer-filters {
        display: flex;
        gap: 4px;
        padding: 4px 8px;
        border-bottom: 1px solid #1e1e3622;
        flex-shrink: 0;
      }

      /* --- Search panel --- */
      slot-view .sv-search-panel {
        padding: 8px;
        display: flex;
        flex-direction: column;
        gap: 8px;
        height: 100%;
      }
      slot-view .sv-search-input {
        width: 100%;
        padding: 4px 8px;
        border: 1px solid ${colors.borderControl};
        border-radius: 4px;
        background: ${colors.bgInput};
        color: ${colors.textPrimary};
        font-family: ${fonts.mono};
        font-size: ${fonts.sizeSm};
        outline: none;
        box-sizing: border-box;
      }
      slot-view :is(.sv-search-input, .sv-new-file-input)::placeholder {
        color: ${colors.textMuted};
        opacity: 1;
      }
      slot-view .sv-search-input:focus {
        border-color: ${colors.accent};
      }
      slot-view .sv-search-results {
        flex: 1;
        overflow-y: auto;
      }
      slot-view .sv-search-file-group {
        margin-bottom: 4px;
      }
      slot-view .sv-search-file-header {
        font-size: ${fonts.sizeXs};
        color: ${colors.textSecondary};
        font-weight: 600;
        padding: 2px 4px;
      }
      slot-view .sv-search-match {
        display: flex;
        gap: 8px;
        padding: 2px 4px 2px 16px;
        cursor: pointer;
        font-size: ${fonts.sizeXs};
        border-radius: 3px;
      }
      slot-view .sv-search-match:hover {
        background: rgba(99, 102, 241, 0.1);
      }
      slot-view .sv-search-line-num {
        color: ${colors.textMuted};
        min-width: 30px;
        text-align: right;
      }
      slot-view .sv-search-line-text {
        color: ${colors.textSecondary};
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      slot-view .sv-search-mode-toggle {
        display: flex;
      }
      slot-view .sv-file-result-name {
        font-weight: 600;
        color: ${colors.textPrimary};
        font-size: ${fonts.sizeXs};
      }
      slot-view .sv-file-result-dir {
        color: ${colors.textMuted};
        font-size: ${fonts.sizeXs};
        margin-left: 4px;
      }
      slot-view .sv-search-status {
        padding: 8px;
        color: ${colors.textMuted};
        font-size: ${fonts.sizeXs};
      }
      slot-view .sv-sidebar-content {
        flex: 1;
        overflow-y: auto;
        min-height: 0;
      }
      slot-view .sv-sidebar-content::-webkit-scrollbar {
        width: 6px;
      }
      slot-view .sv-sidebar-content::-webkit-scrollbar-thumb {
        background: ${colors.textMuted};
        border-radius: 3px;
      }
      /* Source panel needs flex column so pinned + source each scroll independently */
      slot-view .sv-sidebar-content.sv-source-layout {
        display: flex;
        flex-direction: column;
        overflow-y: hidden;
      }

      /* --- Resize handles --- */
      slot-view .sv-resize-h {
        width: 4px;
        cursor: col-resize;
        background: transparent;
        flex-shrink: 0;
        transition: background 0.15s;
      }
      slot-view .sv-resize-h:hover,
      slot-view .sv-resize-h.active {
        background: ${colors.accent};
      }
      slot-view .sv-resize-v {
        height: 4px;
        cursor: row-resize;
        background: transparent;
        flex-shrink: 0;
        transition: background 0.15s;
      }
      slot-view .sv-resize-v:hover,
      slot-view .sv-resize-v.active {
        background: ${colors.accent};
      }
      /* Section headers */
      slot-view .sv-section-header {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 6px 12px;
        cursor: pointer;
        user-select: none;
        text-transform: uppercase;
        font-size: ${fonts.sizeXs};
        letter-spacing: 0.05em;
        color: ${colors.textMuted};
        border-top: 1px solid #1e1e3622;
        flex-shrink: 0;
      }
      slot-view .sv-section-header:first-child {
        border-top: none;
      }
      slot-view .sv-section-header:hover {
        color: ${colors.textSecondary};
        background: rgba(99, 102, 241, 0.05);
      }
      slot-view .sv-section-arrow {
        font-size: 10px;
        width: 12px;
        text-align: center;
        flex-shrink: 0;
      }
      slot-view .sv-section-title {
        font-weight: 600;
      }
      slot-view .sv-section-badge {
        margin-left: auto;
        font-size: ${fonts.sizeXs};
        color: ${colors.textMuted};
      }
      slot-view .sv-unpin-btn {
        margin-left: auto;
        background: none;
        border: none;
        color: ${colors.textMuted};
        font-size: 14px;
        cursor: pointer;
        padding: 0 4px;
        line-height: 1;
      }
      slot-view .sv-unpin-btn:hover {
        color: ${colors.textPrimary};
      }
      slot-view .sv-pinned-body {
        padding: ${spacing.sm};
        overflow-y: auto;
        flex-shrink: 0;
      }
      slot-view .sv-pinned-body::-webkit-scrollbar {
        width: 6px;
      }
      slot-view .sv-pinned-body::-webkit-scrollbar-thumb {
        background: ${colors.textMuted};
        border-radius: 3px;
      }
      slot-view .sv-section-body {
        overflow: hidden;
      }
      slot-view .sv-section-body.sv-pinned-body {
        overflow-y: auto;
      }
      slot-view .sv-section-body.sv-source-body {
        overflow-y: auto;
      }
      slot-view .sv-files-body {
        padding: ${spacing.sm};
      }
      slot-view .sv-source-body {
        padding: ${spacing.sm};
        flex: 1;
        overflow-y: auto;
        min-height: 0;
      }
      slot-view .sv-source-body::-webkit-scrollbar {
        width: 6px;
      }
      slot-view .sv-source-body::-webkit-scrollbar-thumb {
        background: ${colors.textMuted};
        border-radius: 3px;
      }
      slot-view .sv-info-body,
      slot-view .sv-actions-body,
      slot-view .sv-task-body {
        padding: ${spacing.sm} ${spacing.lg};
      }
`;
}
