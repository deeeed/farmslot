import { tabId, type WorkbenchPane, type WorkbenchTab } from './workbench-model.js';

/** What a key pressed on the tabs of a pane does, as tab lists do elsewhere. */
export function tabKeyAction(
  { key, altKey, ctrlKey, metaKey }: Pick<KeyboardEvent, 'key' | 'altKey' | 'ctrlKey' | 'metaKey'>,
  { tabs, active }: WorkbenchPane,
): { focus: WorkbenchTab } | { close: WorkbenchTab } | undefined {
  const at = tabs.findIndex((tab) => tabId(tab) === active);
  const tab = tabs[at];
  if (!tab || altKey || ctrlKey || metaKey) return undefined;
  if (key === 'Delete') return { close: tab };
  const focus = {
    ArrowLeft: tabs.at(at - 1),
    ArrowRight: tabs[(at + 1) % tabs.length],
    Home: tabs[0],
    End: tabs.at(-1),
  }[key];
  return focus && { focus };
}
