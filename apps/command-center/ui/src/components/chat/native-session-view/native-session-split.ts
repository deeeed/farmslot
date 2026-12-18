import { html, nothing } from 'lit';

import { getResourceNativeOwnerId, getResourceWorkspaceKey } from '../../../resource-cache.js';
import {
  clampChatWorkspaceSplitRatio,
  DEFAULT_CHAT_WORKSPACE_SPLIT,
  MAX_CHAT_WORKSPACE_SPLIT,
  MIN_CHAT_WORKSPACE_SPLIT,
  readChatWorkspaceSplitRatio,
  resolveDispatchPreferenceScope,
  writeChatWorkspaceSplitRatio,
} from '../../../utils/ui-preferences-storage.js';

import {
  chatWorkspaceSplitFromPointer,
  type ChatWorkspaceSplitHost,
  chatWorkspaceSplitVisible,
  nextChatWorkspaceSplitForKey,
  onWorkspaceExpandToggle,
  type WorkspaceExpandToggleDetail,
} from './native-session-split-model.js';

export { chatWorkspaceLayoutClass, chatWorkspaceSplitStyle } from './native-session-split-model.js';

function splitScopeKey(): string | undefined {
  return resolveDispatchPreferenceScope(getResourceNativeOwnerId(), getResourceWorkspaceKey());
}

export function readSavedChatWorkspaceSplit(): number {
  return readChatWorkspaceSplitRatio(splitScopeKey());
}

function commitSplit(host: ChatWorkspaceSplitHost, ratio: number): void {
  host.workspaceSplitRatio = clampChatWorkspaceSplitRatio(ratio);
  writeChatWorkspaceSplitRatio(host.workspaceSplitRatio, splitScopeKey());
}

function pointerRatio(host: ChatWorkspaceSplitHost, event: PointerEvent): void {
  const layout = (event.currentTarget as HTMLElement).parentElement;
  if (!layout) return;
  const rect = layout.getBoundingClientRect();
  host.workspaceSplitRatio = chatWorkspaceSplitFromPointer(event.clientX, rect.left, rect.width);
}

export function renderChatWorkspaceDivider(host: ChatWorkspaceSplitHost) {
  if (!chatWorkspaceSplitVisible(host) || host.workspaceExpanded) return nothing;
  const percent = Math.round(clampChatWorkspaceSplitRatio(host.workspaceSplitRatio) * 100);
  return html`<div
    class="chat-workspace-divider ${host.workspaceSplitDragging ? 'dragging' : ''}"
    data-testid="chat-workspace-divider"
    role="separator"
    tabindex="0"
    aria-orientation="vertical"
    aria-label="Resize Chat and Workspace (arrow keys, double-click resets 50/50)"
    title="Drag to resize · double-click to reset 50/50"
    aria-valuemin=${Math.round(MIN_CHAT_WORKSPACE_SPLIT * 100)}
    aria-valuemax=${Math.round(MAX_CHAT_WORKSPACE_SPLIT * 100)}
    aria-valuenow=${percent}
    @pointerdown=${(event: PointerEvent) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const divider = event.currentTarget as HTMLElement;
      // preventDefault also blocks focus; focus explicitly so arrow keys resize after a click.
      divider.focus({ preventScroll: true });
      divider.setPointerCapture?.(event.pointerId);
      host.workspaceSplitDragging = true;
    }}
    @pointermove=${(event: PointerEvent) => {
      if (host.workspaceSplitDragging) pointerRatio(host, event);
    }}
    @pointerup=${(event: PointerEvent) => {
      if (!host.workspaceSplitDragging) return;
      host.workspaceSplitDragging = false;
      (event.currentTarget as HTMLElement).releasePointerCapture?.(event.pointerId);
      commitSplit(host, host.workspaceSplitRatio);
    }}
    @lostpointercapture=${() => {
      if (!host.workspaceSplitDragging) return;
      host.workspaceSplitDragging = false;
      commitSplit(host, host.workspaceSplitRatio);
    }}
    @dblclick=${() => commitSplit(host, DEFAULT_CHAT_WORKSPACE_SPLIT)}
    @keydown=${(event: KeyboardEvent) => {
      const next = nextChatWorkspaceSplitForKey(host.workspaceSplitRatio, event.key);
      if (next === null) return;
      event.preventDefault();
      commitSplit(host, next);
    }}
  ></div>`;
}

/** `@workspace-expand-toggle` listener for the `<native-workspace>` beside Chat. */
export function workspaceExpandListener(host: ChatWorkspaceSplitHost) {
  return (event: CustomEvent<WorkspaceExpandToggleDetail>) => onWorkspaceExpandToggle(host, event);
}
