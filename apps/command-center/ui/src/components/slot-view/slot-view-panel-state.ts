import { panelStateScope } from '../../utils/panel-state-scope.js';
import { readPanelState, savePanelState } from '../../utils/panel-state-storage.js';

import type { SlotView } from './slot-view.js';
import {
  clearSlotViewPanelParams,
  requestedResourceFromHash,
  slotViewHashNamesDrawer,
} from './slot-view-url-state.js';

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
  | '_reviewFullWidth'
  | '_urlOpenedPanels'
  | '_panelScope'
>;

function urlNamesPanel(panel: SlotViewPanel): boolean {
  if (panel === 'resource') return Boolean(requestedResourceFromHash());
  return panel === 'review' && slotViewHashNamesDrawer();
}

function showPanel(view: SlotViewPanelTarget, panel: SlotViewPanel, open: boolean): void {
  view[PANEL_FIELDS[panel]] = open;
  // A closed drawer that stayed maximized would leave the editor hidden.
  if (panel === 'review' && !open) view._reviewFullWidth = false;
}

/** The operator opened or closed a panel: show it and remember it for this slot. */
export function setSlotViewPanelOpen(
  view: SlotViewPanelTarget,
  panel: SlotViewPanel,
  open: boolean,
  scope = panelStateScope(),
): void {
  showPanel(view, panel, open);
  view._urlOpenedPanels.delete(panel);
  if (!view.slotId) return;
  savePanelState({ kind: 'slot', slotId: view.slotId }, panel, open, scope);
  // At once: a file still loading reads the address again when it arrives.
  if (!open) clearSlotViewPanelParams(view.slotId, panel);
}

/** Shows this slot's panels: those the address names, then the saved ones, else closed. */
export function restoreSlotViewPanels(view: SlotViewPanelTarget, scope = panelStateScope()): void {
  view._panelScope = scope;
  const saved = readPanelState({ kind: 'slot', slotId: view.slotId }, scope);
  view._urlOpenedPanels.clear();
  for (const panel of PANELS) {
    const named = urlNamesPanel(panel);
    if (named && !saved[panel]) view._urlOpenedPanels.add(panel);
    showPanel(view, panel, named || (saved[panel] ?? false));
  }
}

/** Saved choices belong to an owner, who can become known, or change, after the view connects. */
export function restoreSlotViewPanelsForOwner(
  view: SlotViewPanelTarget,
  scope = panelStateScope(),
): void {
  if (view.slotId && scope && scope !== view._panelScope) restoreSlotViewPanels(view, scope);
}

/** The address changed within this slot. A panel it no longer names returns to its saved state. */
export function syncSlotViewPanelsWithUrl(
  view: SlotViewPanelTarget,
  scope = panelStateScope(),
): void {
  const saved = readPanelState({ kind: 'slot', slotId: view.slotId }, scope);
  for (const panel of PANELS) {
    if (urlNamesPanel(panel)) {
      if (!view[PANEL_FIELDS[panel]]) view._urlOpenedPanels.add(panel);
      showPanel(view, panel, true);
    } else if (view._urlOpenedPanels.delete(panel)) {
      showPanel(view, panel, saved[panel] ?? false);
    }
  }
}
