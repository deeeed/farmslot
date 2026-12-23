import { readSavedContext, saveSavedContext } from '../../utils/panel-state-storage.js';
import { safeLsGet, safeLsRemove } from '../../utils/storage.js';
import {
  clampWorkbenchShare,
  hasWorkbenchPrefs,
  readWorkbenchPrefs,
  saveWorkbenchPrefs,
} from '../../utils/workbench-prefs-storage.js';

export const SLOT_WORKBENCH_ROUTE = 'slot';

/** Where sizes were kept before every route had its own workbench position and sizes. */
export const RETIRED_LAYOUT_KEYS = ['farmslot:slot-view-prefs:v2', 'farmslot:slot-view-layout'];

export interface SlotViewSizes {
  /** Width of the recipe drawer. */
  drawer: number;
  /** Height of the pinned folder in Changes. */
  pinned: number;
}

const DEFAULT_SIZES: SlotViewSizes = { drawer: 480, pinned: 200 };

export function readSlotViewSizes(scope: string | undefined): SlotViewSizes {
  return { ...DEFAULT_SIZES, ...readWorkbenchPrefs(SLOT_WORKBENCH_ROUTE, scope).sizes };
}

export function saveSlotViewSizes(sizes: SlotViewSizes, scope: string | undefined): void {
  saveWorkbenchPrefs(SLOT_WORKBENCH_ROUTE, { sizes: { ...sizes } }, scope);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function retiredLayout(): Record<string, unknown> | undefined {
  for (const key of RETIRED_LAYOUT_KEYS) {
    const raw = safeLsGet(key);
    if (!raw) continue;
    try {
      const value: unknown = JSON.parse(raw);
      if (isRecord(value)) return value;
    } catch {
      // Browser-local convenience data: unreadable sizes count as never saved.
      continue;
    }
  }
  return undefined;
}

/**
 * Takes over the sizes and the chosen agent contexts of the former layout once, for the first
 * owner to appear, and removes it. Sizes left at their default are not taken over.
 */
export function importRetiredSlotViewLayout(
  scope: string,
  screen = { width: window.innerWidth, height: window.innerHeight },
): void {
  const old = retiredLayout();
  if (old) {
    const changed = (name: string, initial: number) => {
      const value = old[name];
      return typeof value === 'number' && value > 0 && value !== initial ? value : undefined;
    };
    const drawer = changed('reviewPanelWidth', DEFAULT_SIZES.drawer);
    const pinned = changed('pinnedHeight', DEFAULT_SIZES.pinned);
    // The gates were read in the drawer, and chat had the terminal's height below the editor.
    const chat = changed('terminalHeight', 250);
    const saved =
      hasWorkbenchPrefs(SLOT_WORKBENCH_ROUTE, scope) ||
      saveWorkbenchPrefs(
        SLOT_WORKBENCH_ROUTE,
        {
          ...(drawer ? { side: clampWorkbenchShare(drawer / screen.width) } : {}),
          ...(chat ? { top: clampWorkbenchShare(1 - chat / screen.height) } : {}),
          sizes: { ...(drawer ? { drawer } : {}), ...(pinned ? { pinned } : {}) },
        },
        scope,
      );
    // Refused by the browser: keep the former layout for the next visit.
    if (!saved) return;
    for (const [slotId, contextId] of Object.entries(
      isRecord(old.selectedAgentContextIds) ? old.selectedAgentContextIds : {},
    )) {
      const owner = { kind: 'slot' as const, slotId };
      if (typeof contextId === 'string' && !readSavedContext(owner, scope))
        saveSavedContext(owner, contextId, scope);
    }
  }
  for (const key of RETIRED_LAYOUT_KEYS) if (safeLsGet(key) !== null) safeLsRemove(key);
}
