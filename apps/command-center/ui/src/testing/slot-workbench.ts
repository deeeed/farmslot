/**
 * Gives a plain view object of a node test the workbench of a slot in Chat mode: the real one, with the
 * tabs given, but nothing to render. Files read back through the view's own accessors.
 */
import type { SlotView } from '../components/slot-view/slot-view.js';
import { SlotLayout } from '../components/slot-view/slot-view-ide.js';
import type { OpenFile } from '../components/slot-view/slot-view-model.js';
import {
  isSlotTool,
  knownSlotTab,
  slotItem,
  slotTabsFromParams,
  slotTool,
  slotViewActiveFile,
  slotViewOpenFiles,
} from '../components/slot-view/slot-view-tabs.js';
import { namedWorkbenchPosition } from '../components/workbench/workbench-panes.js';
import { hashParams } from '../utils/url-state.js';

import { FakeControllerHost } from './fake-controller-host.js';

class ChatLayout extends SlotLayout {
  override get mode() {
    return 'chat' as const;
  }
}

export function slotWorkbench(files: readonly OpenFile[] = [], slotId = ''): SlotLayout {
  const workbench = new ChatLayout(new FakeControllerHost(), {
    route: 'slot',
    owner: () => (slotId ? { kind: 'slot', slotId } : undefined),
    named() {
      const params = hashParams();
      return { tabs: slotTabsFromParams(params), position: namedWorkbenchPosition(params) };
    },
    nameable: (tab) => tab.ref !== '' || isSlotTool(tab.kind),
    known: knownSlotTab,
    label: (tab) => tab.ref || tab.kind,
    render: () => undefined,
    home: () => slotTool('files'),
    changed: () => undefined,
  });
  for (const { path, type, pinned } of files) workbench.open(slotItem(type, path, !pinned));
  return workbench;
}

type Tabbed = Pick<SlotView, '_workbench' | '_openFiles' | '_activeFile'>;

export function withSlotWorkbench<View extends object>(
  view: View,
  files: readonly OpenFile[] = [],
): View & Tabbed {
  const _workbench = slotWorkbench(files);
  return Object.defineProperties(Object.assign(view, { _workbench }), {
    _openFiles: { configurable: true, get: () => slotViewOpenFiles({ _workbench }) },
    _activeFile: { configurable: true, get: () => slotViewActiveFile({ _workbench }) },
  }) as View & Tabbed;
}
