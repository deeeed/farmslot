import { html, nothing } from 'lit';

import './workspace-terminal.js';

import { renderWorkspaceHeader, type WorkspaceHeaderContext } from './workspace-renderers.js';

/** The shared header over the chat's live tmux panes. */
export function renderWorkspaceTerminalTab(
  header: Omit<WorkspaceHeaderContext, 'tab' | 'testFilterControls'>,
  target: {
    sessionId: string;
    executionNodeId: string;
    sessionCwd: string;
    disableUrlSync?: boolean;
  },
) {
  return html`${renderWorkspaceHeader({
      ...header,
      tab: 'terminal',
      testFilterControls: nothing,
    })}<workspace-terminal
      data-testid="workspace-terminal"
      .sessionId=${target.sessionId}
      .executionNodeId=${target.executionNodeId}
      .sessionCwd=${target.sessionCwd}
      .disableUrlSync=${Boolean(target.disableUrlSync)}
    ></workspace-terminal>`;
}
