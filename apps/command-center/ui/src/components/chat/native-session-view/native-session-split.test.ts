import assert from 'node:assert/strict';
import test from 'node:test';

import {
  chatWorkspaceLayoutClass,
  chatWorkspaceSplitFromPointer,
  type ChatWorkspaceSplitHost,
  chatWorkspaceSplitStyle,
  nextChatWorkspaceSplitForKey,
  onWorkspaceExpandToggle,
  type WorkspaceExpandToggleDetail,
} from './native-session-split-model.js';

function splitHost(overrides: Partial<ChatWorkspaceSplitHost> = {}): ChatWorkspaceSplitHost {
  return {
    workspace: true,
    workspaceAllowed: true,
    compact: false,
    workspaceSplitRatio: 0.5,
    workspaceExpanded: false,
    workspaceSplitDragging: false,
    ...overrides,
  };
}

test('divider keys step and clamp the chat share, Enter resets to 50/50', () => {
  assert.equal(nextChatWorkspaceSplitForKey(0.5, 'ArrowLeft'), 0.45);
  assert.equal(nextChatWorkspaceSplitForKey(0.5, 'ArrowRight'), 0.55);
  assert.equal(nextChatWorkspaceSplitForKey(0.26, 'ArrowLeft'), 0.25);
  assert.equal(nextChatWorkspaceSplitForKey(0.74, 'ArrowRight'), 0.75);
  assert.equal(nextChatWorkspaceSplitForKey(0.3, 'Home'), 0.25);
  assert.equal(nextChatWorkspaceSplitForKey(0.3, 'End'), 0.75);
  assert.equal(nextChatWorkspaceSplitForKey(0.7, 'Enter'), 0.5);
  assert.equal(nextChatWorkspaceSplitForKey(0.7, 'a'), null);
});

test('pointer position maps to a clamped chat share of the layout width', () => {
  assert.equal(chatWorkspaceSplitFromPointer(400, 0, 1000), 0.4);
  assert.equal(chatWorkspaceSplitFromPointer(50, 0, 1000), 0.25);
  assert.equal(chatWorkspaceSplitFromPointer(990, 0, 1000), 0.75);
  assert.equal(chatWorkspaceSplitFromPointer(600, 100, 1000), 0.5);
  assert.equal(chatWorkspaceSplitFromPointer(600, 0, 0), 0.5);
});

test('layout class and track style follow workspace, compact, and expand state', () => {
  assert.equal(
    chatWorkspaceLayoutClass(splitHost({ workspace: false })),
    'layout conversation-only',
  );
  assert.equal(chatWorkspaceLayoutClass(splitHost({ compact: true })), 'layout workspace-visible');
  assert.equal(chatWorkspaceLayoutClass(splitHost()), 'layout workspace-visible workspace-split');
  assert.equal(
    chatWorkspaceLayoutClass(splitHost({ workspaceExpanded: true })),
    'layout workspace-visible workspace-split workspace-expanded',
  );
  assert.equal(
    chatWorkspaceSplitStyle(splitHost({ workspaceSplitRatio: 0.4 })),
    '--chat-pane-fr: 0.4fr; --workspace-pane-fr: 0.6fr',
  );
  assert.equal(
    chatWorkspaceSplitStyle(splitHost({ workspaceSplitRatio: 0.05 })),
    '--chat-pane-fr: 0.25fr; --workspace-pane-fr: 0.75fr',
  );
  assert.equal(chatWorkspaceSplitStyle(splitHost({ compact: true })), '');
});

test('expand toggle event sets and clears the expanded workspace state', () => {
  const host = splitHost();
  let stopped = 0;
  const event = (expanded: boolean) =>
    Object.assign(
      new CustomEvent<WorkspaceExpandToggleDetail>('workspace-expand-toggle', {
        detail: { expanded },
      }),
      { stopPropagation: () => stopped++ },
    );
  onWorkspaceExpandToggle(host, event(true));
  assert.equal(host.workspaceExpanded, true);
  onWorkspaceExpandToggle(host, event(false));
  assert.equal(host.workspaceExpanded, false);
  assert.equal(stopped, 2);
});

test('a peeked session opens the side pane on desktop with or without Workspace', () => {
  const peekSession = {
    sessionId: 's-2',
    executionNodeId: 'macwork',
    hash: '#native?sessionId=s-2',
  };
  assert.equal(
    chatWorkspaceLayoutClass(splitHost({ workspace: false, peekSession })),
    'layout workspace-visible workspace-split',
  );
  assert.equal(
    chatWorkspaceLayoutClass(splitHost({ workspace: false, workspaceAllowed: false, peekSession })),
    'layout workspace-visible workspace-split',
  );
  assert.equal(
    chatWorkspaceSplitStyle(splitHost({ workspace: false, peekSession, workspaceSplitRatio: 0.6 })),
    '--chat-pane-fr: 0.6fr; --workspace-pane-fr: 0.4fr',
  );
  assert.equal(
    chatWorkspaceLayoutClass(splitHost({ workspace: false, workspaceAllowed: false })),
    'layout conversation-only',
  );
});
