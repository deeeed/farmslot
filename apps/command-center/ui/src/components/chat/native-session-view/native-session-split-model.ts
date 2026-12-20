import {
  clampChatWorkspaceSplitRatio,
  DEFAULT_CHAT_WORKSPACE_SPLIT,
  MAX_CHAT_WORKSPACE_SPLIT,
  MIN_CHAT_WORKSPACE_SPLIT,
} from '../../../utils/ui-preferences-storage.js';

/** Keyboard step for the Chat / Workspace divider (ArrowLeft / ArrowRight). */
export const CHAT_WORKSPACE_SPLIT_STEP = 0.05;

export interface ChatWorkspaceSplitHost {
  workspace: boolean;
  readonly workspaceAllowed: boolean;
  compact: boolean;
  workspaceSplitRatio: number;
  workspaceExpanded: boolean;
  workspaceSplitDragging: boolean;
  /** A linked session shown beside Chat in place of Workspace. */
  readonly peekSession?: unknown;
}

/** Divider keyboard model: arrows step, Home/End jump to the clamps, Enter resets to 50/50. */
export function nextChatWorkspaceSplitForKey(ratio: number, key: string): number | null {
  if (key === 'ArrowLeft') return clampChatWorkspaceSplitRatio(ratio - CHAT_WORKSPACE_SPLIT_STEP);
  if (key === 'ArrowRight') return clampChatWorkspaceSplitRatio(ratio + CHAT_WORKSPACE_SPLIT_STEP);
  if (key === 'Home') return MIN_CHAT_WORKSPACE_SPLIT;
  if (key === 'End') return MAX_CHAT_WORKSPACE_SPLIT;
  if (key === 'Enter') return DEFAULT_CHAT_WORKSPACE_SPLIT;
  return null;
}

/** The Chat share for a pointer at `clientX` over a layout spanning `left`..`left + width`. */
export function chatWorkspaceSplitFromPointer(clientX: number, left: number, width: number) {
  if (!(width > 0)) return DEFAULT_CHAT_WORKSPACE_SPLIT;
  return clampChatWorkspaceSplitRatio((clientX - left) / width);
}

/** Workspace, or a peeked session, has the pane beside Chat. */
export function chatSidePaneOpen(host: ChatWorkspaceSplitHost): boolean {
  return (host.workspace && host.workspaceAllowed) || Boolean(host.peekSession);
}

export function chatWorkspaceSplitVisible(host: ChatWorkspaceSplitHost): boolean {
  return chatSidePaneOpen(host) && !host.compact;
}

export function chatWorkspaceLayoutClass(host: ChatWorkspaceSplitHost): string {
  if (!chatSidePaneOpen(host)) return 'layout conversation-only';
  if (!chatWorkspaceSplitVisible(host)) return 'layout workspace-visible';
  const expanded = host.workspaceExpanded ? ' workspace-expanded' : '';
  return `layout workspace-visible workspace-split${expanded}`;
}

/** Grid track shares as CSS custom properties, so the stylesheet keeps the min-width clamps. */
export function chatWorkspaceSplitStyle(host: ChatWorkspaceSplitHost): string {
  if (!chatWorkspaceSplitVisible(host)) return '';
  const chat = clampChatWorkspaceSplitRatio(host.workspaceSplitRatio);
  return `--chat-pane-fr: ${chat}fr; --workspace-pane-fr: ${Math.round((1 - chat) * 1000) / 1000}fr`;
}

/** `<native-workspace>` asks to take the full session width (or give it back). */
export interface WorkspaceExpandToggleDetail {
  expanded: boolean;
}

export function onWorkspaceExpandToggle(
  host: ChatWorkspaceSplitHost,
  event: CustomEvent<WorkspaceExpandToggleDetail>,
): void {
  event.stopPropagation();
  host.workspaceExpanded = Boolean(event.detail?.expanded);
}
