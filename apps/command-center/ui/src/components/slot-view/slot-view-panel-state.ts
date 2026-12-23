import { panelStateScope } from '../../utils/panel-state-scope.js';
import {
  readPanelState,
  readSavedContext,
  savePanelState,
  saveSavedContext,
} from '../../utils/panel-state-storage.js';

import type { SlotView } from './slot-view.js';
import {
  importRetiredSlotViewLayout,
  readSlotViewSizes,
  saveSlotViewSizes,
} from './slot-view-layout.js';
import { clearSlotViewDrawerParams, slotViewHashNamesDrawer } from './slot-view-url-state.js';

/** The run's steps above the chat, and the recipe drawer. The workbench keeps its own state. */
export type SlotViewPanel = 'run' | 'review';

const PANEL_FIELDS = {
  run: '_runPanelOpen',
  review: '_reviewPanelOpen',
} as const satisfies Record<SlotViewPanel, keyof SlotView>;

/** Folded sections are saved beside the panels, under this prefix. */
const SECTION = 'section:';

const PANELS: readonly SlotViewPanel[] = ['run', 'review'];

export type SlotViewPanelTarget = Pick<
  SlotView,
  | 'slotId'
  | '_runPanelOpen'
  | '_reviewPanelOpen'
  | '_reviewFullWidth'
  | '_urlOpenedPanels'
  | '_panelScope'
  | '_sections'
  | '_selectedAgentContextId'
  | '_reviewPanelWidth'
  | '_pinnedHeight'
>;

const DEFAULT_SECTIONS = { source: true, pinned: true, info: true, actions: true, run: true };

function urlNamesPanel(panel: SlotViewPanel): boolean {
  return panel === 'review' && slotViewHashNamesDrawer();
}

function showPanel(view: SlotViewPanelTarget, panel: SlotViewPanel, open: boolean): void {
  view[PANEL_FIELDS[panel]] = open;
  // A closed drawer that stayed maximized would leave the chat hidden.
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
  if (!open && panel === 'review') clearSlotViewDrawerParams(view.slotId);
}

/** Shows this slot's panels: those the address names, then the saved ones, else closed. */
export function restoreSlotViewPanels(view: SlotViewPanelTarget, scope = panelStateScope()): void {
  view._panelScope = scope;
  if (scope) importRetiredSlotViewLayout(scope);
  const owner = { kind: 'slot' as const, slotId: view.slotId };
  const saved = readPanelState(owner, scope);
  view._sections = {
    ...DEFAULT_SECTIONS,
    ...Object.fromEntries(
      Object.entries(saved).flatMap(([name, open]) =>
        name.startsWith(SECTION) ? [[name.slice(SECTION.length), open]] : [],
      ),
    ),
  };
  view._selectedAgentContextId = readSavedContext(owner, scope) || 'primary';
  const sizes = readSlotViewSizes(scope);
  view._reviewPanelWidth = sizes.drawer;
  view._pinnedHeight = sizes.pinned;
  view._urlOpenedPanels.clear();
  for (const panel of PANELS) {
    const named = urlNamesPanel(panel);
    if (named && !saved[panel]) view._urlOpenedPanels.add(panel);
    showPanel(view, panel, named || (saved[panel] ?? false));
  }
}

/** Keeps the drawer's and the pinned folder's size for every slot. */
export function saveSlotViewLayout(
  view: Pick<SlotView, '_reviewPanelWidth' | '_pinnedHeight'>,
): void {
  saveSlotViewSizes(
    { drawer: view._reviewPanelWidth, pinned: view._pinnedHeight },
    panelStateScope(),
  );
}

/** The operator folded or unfolded a section of a tool. */
export function toggleSlotViewSection(
  view: Pick<SlotView, 'slotId' | '_sections'>,
  name: string,
): void {
  const open = !(view._sections[name] ?? true);
  view._sections = { ...view._sections, [name]: open };
  if (view.slotId)
    savePanelState(
      { kind: 'slot', slotId: view.slotId },
      `${SECTION}${name}`,
      open,
      panelStateScope(),
    );
}

/** Shows an agent context of this slot from now on; 'primary' is the first one. */
export function chooseSlotViewContext(
  view: Pick<SlotView, 'slotId' | '_selectedAgentContextId'>,
  contextId: string,
): void {
  if (view._selectedAgentContextId === contextId) return;
  view._selectedAgentContextId = contextId;
  if (view.slotId)
    saveSavedContext(
      { kind: 'slot', slotId: view.slotId },
      contextId === 'primary' ? '' : contextId,
      panelStateScope(),
    );
}

/** Saved choices belong to an owner, who can become known, or change, after the view connects. */
export function restoreSlotViewPanelsForOwner(
  view: SlotViewPanelTarget,
  scope = panelStateScope(),
): void {
  if (view.slotId && scope && scope !== view._panelScope) restoreSlotViewPanels(view, scope);
}

/** The address changed within this slot. A drawer it no longer names returns to its saved state. */
export function syncSlotViewDrawerWithUrl(
  view: SlotViewPanelTarget,
  scope = panelStateScope(),
): void {
  if (urlNamesPanel('review')) {
    if (!view._reviewPanelOpen) view._urlOpenedPanels.add('review');
    showPanel(view, 'review', true);
  } else if (view._urlOpenedPanels.delete('review')) {
    const saved = readPanelState({ kind: 'slot', slotId: view.slotId }, scope);
    showPanel(view, 'review', saved.review ?? false);
  }
}
