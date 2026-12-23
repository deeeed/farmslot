import { css, unsafeCSS } from 'lit';

import { colors } from '../../styles/theme-tokens.js';

/** Draggable Chat / Workspace split (ratio from `--chat-pane-fr` / `--workspace-pane-fr`). */
export const nativeSessionSplitStyles = css`
  .layout.workspace-split {
    grid-template-columns:
      minmax(320px, var(--chat-pane-fr, 1fr))
      6px
      minmax(350px, var(--workspace-pane-fr, 1fr));
  }
  .layout.workspace-split native-workspace {
    border-left: 0;
  }
  .layout.workspace-split.workspace-expanded {
    grid-template-columns: minmax(0, 1fr);
  }
  .layout.workspace-expanded .conversation {
    display: none;
  }
  .chat-workspace-divider {
    position: relative;
    cursor: col-resize;
    background: ${unsafeCSS(colors.bgCardHover)};
    background-clip: content-box;
    padding: 0 2px;
    touch-action: none;
    outline: none;
  }
  .chat-workspace-divider:hover,
  .chat-workspace-divider:focus-visible,
  .chat-workspace-divider.dragging {
    background: ${unsafeCSS(colors.accent)};
    background-clip: content-box;
    padding: 0 1px;
  }
  /* The other pane sits under Workspace, or beside the chat when Workspace is closed. */
  @media (min-width: 1001px) {
    .layout:has(> workspace-file-pane) {
      grid-template-rows: minmax(0, 1fr) minmax(0, 1fr);
    }
    .layout:has(> workspace-file-pane) > .conversation,
    .layout:has(> workspace-file-pane) > .chat-workspace-divider {
      grid-row: 1 / span 2;
    }
    .layout > workspace-file-pane {
      grid-column: -2;
    }
    .layout.conversation-only:has(> workspace-file-pane) {
      grid-template-columns: minmax(320px, 1fr) minmax(350px, 1fr);
    }
    .layout.conversation-only > workspace-file-pane {
      grid-row: 1 / span 2;
    }
  }
  @media (max-width: 1000px) {
    .layout:has(> workspace-file-pane) {
      grid-template-rows: minmax(0, 1fr) minmax(0, 1fr);
    }
    .layout.workspace-split {
      grid-template-columns: minmax(0, 1fr);
    }
    .layout.workspace-split .chat-workspace-divider {
      display: none;
    }
  }
`;
