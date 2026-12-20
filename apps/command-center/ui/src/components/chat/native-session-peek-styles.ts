import { css, unsafeCSS } from 'lit';

import { colors, fonts } from '../../styles/theme-tokens.js';

import { workspaceExpandToggleStyles } from './native-workspace/workspace-chrome-controls.js';

/** A linked session shown beside Chat (`native-session-peek-renderers.ts`). */
export const nativeSessionPeekStyles = [
  workspaceExpandToggleStyles,
  css`
    .layout native-workspace[hidden] {
      display: none;
    }
    .session-peek {
      display: flex;
      flex-direction: column;
      min-width: 0;
      min-height: 0;
      overflow: hidden;
      border-left: 1px solid ${unsafeCSS(colors.bgCardHover)};
    }
    .layout.workspace-split .session-peek {
      border-left: 0;
    }
    .session-peek-bar {
      display: flex;
      align-items: center;
      gap: 6px;
      min-height: 34px;
      padding: 3px 8px;
      background: ${unsafeCSS(colors.bgSurface)};
      border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
    }
    .session-peek-title {
      flex: 1 1 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: ${unsafeCSS(colors.textPrimary)};
      font-weight: 600;
    }
    .session-peek-node {
      flex-shrink: 0;
      padding: 1px 7px;
      border-radius: 999px;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      color: ${unsafeCSS(colors.textMuted)};
      font-size: 11px;
    }
    .session-peek-open,
    .session-peek-btn {
      flex-shrink: 0;
      padding: 2px 8px;
      min-height: 24px;
      border-radius: 5px;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      background: transparent;
      color: ${unsafeCSS(colors.textSecondary)};
      font: inherit;
      font-size: 11px;
      line-height: 18px;
      text-decoration: none;
      cursor: pointer;
    }
    .session-peek-open:hover,
    .session-peek-btn:hover {
      background: ${unsafeCSS(colors.bgCardHover)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .session-peek > native-session-view {
      flex: 1 1 auto;
      min-height: 0;
    }
  `,
];
