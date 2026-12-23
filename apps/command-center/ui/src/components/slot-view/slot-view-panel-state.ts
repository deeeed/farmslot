import {
  panelStateScope,
  readPanelState,
  savePanelState,
} from '../../utils/panel-state-storage.js';

import type { SlotView } from './slot-view.js';
import { requestedResourceFromHash, slotViewHashNamesDrawer } from './slot-view-url-state.js';

export type SlotViewPanel = 'task' | 'resource' | 'run' | 'review';

const PANEL_FIELDS = {
  task: '_taskPanelOpen',
  resource: '_resourcePanelOpen',
  run: '_runPanelOpen',
  review: '_reviewPanelOpen',
} as const satisfies Record<SlotViewPanel, keyof SlotView>;

const PANELS: readonly SlotViewPanel[] = ['task', 'resource', 'run', 'review'];

export type SlotViewPanelTarget = Pick<
  SlotView,
  | 'slotId'
  | '_taskPanelOpen'
  | '_resourcePanelOpen'
  | '_runPanelOpen'
  | '_reviewPanelOpen'
  | '_urlOpenedPanels'
  | '_panelScope'
>;

function urlNamesPanel(panel: SlotViewPanel): boolean {
  if (panel === 'resource') return Boolean(requestedResourceFromHash());
  return panel === 'review' && slotViewHashNamesDrawer();
}

/** The operator opened or closed a panel: show it and remember it for this slot. */
export function setSlotViewPanelOpen(
  view: SlotViewPanelTarget,
  panel: SlotViewPanel,
  open: boolean,
): void {
  view[PANEL_FIELDS[panel]] = open;
  view._urlOpenedPanels.delete(panel);
  if (view.slotId) savePanelState({ kind: 'slot', slotId: view.slotId }, panel, open);
}

/** Shows this slot's panels: those the address names, then the saved ones, else closed. */
export function restoreSlotViewPanels(view: SlotViewPanelTarget): void {
  view._panelScope = panelStateScope();
  const saved = readPanelState({ kind: 'slot', slotId: view.slotId });
  view._urlOpenedPanels.clear();
  for (const panel of PANELS) {
    const named = urlNamesPanel(panel);
    if (named && !saved[panel]) view._urlOpenedPanels.add(panel);
    view[PANEL_FIELDS[panel]] = named || (saved[panel] ?? false);
  }
}

/** Saved choices belong to an owner, who can become known, or change, after the view connects. */
export function restoreSlotViewPanelsForOwner(view: SlotViewPanelTarget): void {
  const scope = panelStateScope();
  if (view.slotId && scope && scope !== view._panelScope) restoreSlotViewPanels(view);
}

/** The address changed within this slot. A panel it no longer names returns to its saved state. */
export function syncSlotViewPanelsWithUrl(view: SlotViewPanelTarget): void {
  const saved = readPanelState({ kind: 'slot', slotId: view.slotId });
  for (const panel of PANELS) {
    const field = PANEL_FIELDS[panel];
    if (urlNamesPanel(panel)) {
      if (!view[field]) view._urlOpenedPanels.add(panel);
      view[field] = true;
    } else if (view._urlOpenedPanels.delete(panel)) {
      view[field] = saved[panel] ?? false;
    }
  }
}
