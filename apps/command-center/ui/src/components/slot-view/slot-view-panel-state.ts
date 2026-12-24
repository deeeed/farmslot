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

/** Folded sections are saved beside the panel, under this prefix. */
const SECTION = 'section:';

export type SlotViewPanelTarget = Pick<
  SlotView,
  | 'slotId'
  | '_runPanelOpen'
  | '_panelScope'
  | '_sections'
  | '_selectedAgentContextId'
  | '_pinnedHeight'
>;

const DEFAULT_SECTIONS = { source: true, pinned: true, info: true, actions: true, run: true };

/** The operator opened or closed the run's steps: remember it for this slot. */
export function setSlotViewRunPanelOpen(
  view: Pick<SlotView, 'slotId' | '_runPanelOpen'>,
  open: boolean,
  scope = panelStateScope(),
): void {
  view._runPanelOpen = open;
  if (view.slotId) savePanelState({ kind: 'slot', slotId: view.slotId }, 'run', open, scope);
}

/** Shows this slot as the operator left it: the run's steps, sections, context and sizes. */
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
  view._pinnedHeight = readSlotViewSizes(scope).pinned;
  view._runPanelOpen = saved.run ?? false;
}

/** Keeps the pinned folder's height for every slot. */
export function saveSlotViewLayout(view: Pick<SlotView, '_pinnedHeight'>): void {
  saveSlotViewSizes({ pinned: view._pinnedHeight }, panelStateScope());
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
