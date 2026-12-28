import type { ChatOpenDropDetail } from '../chat/chat-drop-link.js';
import type { ChatOpenDiffDetail, ChatOpenFileDetail } from '../chat/chat-open-events.js';
import type { NativeSessionView } from '../chat/native-session-view.js';
import { resolveExternalClickPath } from '../chat/native-session-view/native-session-view-launch-effects.js';
import { workspaceLinkPath } from '../chat/native-session-view/workspace-link-path.js';

import type { SlotView } from './slot-view.js';
import { openSlotViewExternalFile } from './slot-view-external-file.js';
import { openSlotViewIndexedFile } from './slot-view-file-navigation-effects.js';
import { slotLinkTabs } from './slot-view-link-model.js';
import { slotItem } from './slot-view-tabs.js';

/** The chat an event came through. Its links open in this slot's workbench. */
function sourceChat(event: Event): NativeSessionView | undefined {
  return event
    .composedPath()
    .find(
      (target): target is NativeSessionView =>
        target instanceof Element && target.localName === 'native-session-view',
    );
}

/** The linked path in this slot's checkout. Undefined when it lies outside of it. */
function slotPath(view: SlotView, event: Event, path: string): string | undefined {
  const cwd = sourceChat(event)?.session?.cwd ?? view._repoPath;
  return cwd ? workspaceLinkPath(path, cwd, view._repoPath || cwd) : undefined;
}

/** The workbench shows it, so the chat's own handler does not. */
function take(event: Event): void {
  event.preventDefault();
  event.stopPropagation();
}

function openFile(view: SlotView, event: CustomEvent<ChatOpenFileDetail>): void {
  const { path, line = 0, column = 0, otherPane = false } = event.detail;
  const file = slotPath(view, event, path);
  if (!file) {
    openOutside(view, event);
    return;
  }
  take(event);
  void openSlotViewIndexedFile(view, file, line, column, otherPane);
}

/** Outside the checkout only the session's machine has the file. A peeked session shows its own. */
function openOutside(view: SlotView, event: CustomEvent<ChatOpenFileDetail>): void {
  const chat = sourceChat(event);
  const session = chat?.session;
  if (!session?.cwd || !chat?.externalWorkspace) return;
  const { path, line = 0, otherPane = false } = event.detail;
  const file = resolveExternalClickPath(path, session.cwd);
  if (!file) return;
  take(event);
  openSlotViewExternalFile(view, session.id, { path: file, line }, otherPane);
}

function openDrop(view: SlotView, event: CustomEvent<ChatOpenDropDetail>): void {
  take(event);
  view._workbench.open(slotItem('drop', event.detail.key), event.detail.otherPane);
}

/** A file a turn changed: its changes now, or on the branch once they are committed. */
function openDiff(view: SlotView, event: CustomEvent<ChatOpenDiffDetail>): void {
  const path = slotPath(view, event, event.detail.path);
  if (!path) return;
  const { otherPane } = event.detail;
  const change = view._git?.changes.find((file) => file.path === path);
  if (change) {
    take(event);
    void view._handleChangeSelect(path, change.status, otherPane);
    return;
  }
  const committed = view._branchDiffFiles.find((file) => file.path === path);
  // Neither: only the turn itself still has the change, which the chat shows in place.
  if (!committed) return;
  take(event);
  void view._handleBranchDiffSelect(path, committed.status, committed.oldPath, otherPane);
}

/** A link in the chat to a tab of this slot, such as a device, a file or a run step. */
function openAnchor(view: SlotView, event: MouseEvent): void {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
  if (!sourceChat(event)) return;
  const link = event.composedPath().find((target) => target instanceof HTMLAnchorElement);
  const href = link?.getAttribute('href');
  if (!href) return;
  const tabs = slotLinkTabs(href, { slotId: view.slotId, runId: view._linkedRun?.id });
  if (!tabs.length) return;
  take(event);
  // The one to look at comes first, so it opens last.
  for (const tab of [...tabs].reverse()) view._workbench.open(tab, event.altKey);
}

const connected = new WeakMap<SlotView, () => void>();

/** Links in the slot's chat open in its workbench. Caught before the chat's own handlers. */
export function connectSlotViewLinks(view: SlotView): void {
  disconnectSlotViewLinks(view);
  const stop = new AbortController();
  const options = { capture: true, signal: stop.signal };
  view.addEventListener('chat-open-file', (event) => openFile(view, event), options);
  view.addEventListener('chat-open-drop', (event) => openDrop(view, event), options);
  view.addEventListener('chat-open-diff', (event) => openDiff(view, event), options);
  view.addEventListener('chat-toggle-files', () => view._workbench.toggleFiles(), options);
  view.addEventListener('click', (event) => openAnchor(view, event), options);
  connected.set(view, () => stop.abort());
}

export function disconnectSlotViewLinks(view: SlotView): void {
  connected.get(view)?.();
  connected.delete(view);
}
