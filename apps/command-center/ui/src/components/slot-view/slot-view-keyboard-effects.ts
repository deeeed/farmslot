import { APPLE_PLATFORM } from '../../utils/keyboard-chord.js';
import { liveShortcutBindings } from '../../utils/keyboard-shortcuts-live.js';

import type { SlotView } from './slot-view.js';
import { slotViewKeyboardAction } from './slot-view-keyboard-model.js';
import { slotItem } from './slot-view-tabs.js';

export function handleSlotViewGlobalKey(view: SlotView, event: KeyboardEvent): void {
  const target = event.target as HTMLElement;
  const inTerminal = target.closest('terminal-view') !== null;
  const inEditable =
    target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') !==
    null;

  const action = slotViewKeyboardAction(
    {
      key: event.key,
      code: event.code,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      inTerminal,
      inEditable,
      hasSlotId: Boolean(view.slotId),
      modalOpen: view._hasModalOpen(),
      slotSwitcherCount: view._slotSwitcherEntries().length,
      newFilePrompt: view._newFilePrompt,
    },
    APPLE_PLATFORM,
    liveShortcutBindings(),
  );

  switch (action.kind) {
    case 'toggle-sidebar':
      event.preventDefault();
      view._workbench.toggleFiles();
      return;
    case 'toggle-resource-panel':
      event.preventDefault();
      if (view._workbench.ide) view._workbench.toggleStreams();
      else view._workbench.toggleTab(slotItem('device', view._resources[0]?.id ?? ''));
      return;
    case 'new-file':
      event.preventDefault();
      view._promptNewFile();
      return;
    case 'save-file':
      event.preventDefault();
      void view._saveFile();
      return;
    case 'find-file':
      // Also while a dialog is open: the browser would print the page.
      event.preventDefault();
      view._workspaceFiles.showQuickOpen();
      return;
    case 'switch-relative-slot':
      event.preventDefault();
      view._switchRelativeSlot(action.direction);
      return;
    case 'close-new-file-prompt':
      view._newFilePrompt = false;
      return;
    case 'none':
      return;
  }
}
