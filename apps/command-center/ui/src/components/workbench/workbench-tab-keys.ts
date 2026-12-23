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

/**
 * The key press went to a tab that is not the active one any more, or is gone, with its pane or with
 * the whole workbench: then what opens it again takes the focus.
 */
export function focusActiveTab(list: EventTarget | null, updated: Promise<boolean>): void {
  if (!(list instanceof HTMLElement)) return;
  const root = list.getRootNode();
  const dock = list.closest('.wb-dock');
  void updated.then(() => {
    const left = [list, dock].map((place) =>
      place?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]'),
    );
    const target =
      left.find((tab) => tab?.isConnected) ??
      (root instanceof Document || root instanceof ShadowRoot
        ? root.querySelector<HTMLElement>('[data-workbench-opener]')
        : undefined);
    target?.focus();
  });
}
