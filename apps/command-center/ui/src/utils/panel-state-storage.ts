import { getResourceNativeOwnerId, getResourceWorkspaceKey } from '../resource-cache.js';

import { safeLsGet, safeLsKeys, safeLsRemove, safeLsSet } from './storage.js';
import { resolveDispatchPreferenceScope } from './ui-preferences-storage.js';

/** Open panels are remembered for this many slots, and separately for this many sessions. */
export const MAX_SAVED_PANEL_ENTRIES = 50;

/** The slot or session whose panels are saved. */
export type PanelOwner =
  | { kind: 'slot'; slotId: string }
  | { kind: 'native'; executionNodeId: string; sessionId: string };

interface SavedPanels {
  savedAt: number;
  open: Record<string, boolean>;
}

/** Whose choices these are; undefined until the gateway or its saved record names an owner. */
export function panelStateScope(): string | undefined {
  return resolveDispatchPreferenceScope(getResourceNativeOwnerId(), getResourceWorkspaceKey());
}

function ownerPrefix(owner: PanelOwner): string {
  return `farmslot:workbench:v1:${panelStateScope() ?? 'local'}:${owner.kind}:`;
}

export function panelStateKey(owner: PanelOwner): string {
  const id = owner.kind === 'slot' ? owner.slotId : `${owner.executionNodeId}:${owner.sessionId}`;
  return `${ownerPrefix(owner)}${id}`;
}

function readEntry(key: string): SavedPanels | undefined {
  const raw = safeLsGet(key);
  if (!raw) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    // Browser-local convenience data: an unreadable entry counts as never saved.
    return undefined;
  }
  if (!value || typeof value !== 'object' || !('open' in value) || !('savedAt' in value)) {
    return undefined;
  }
  const { open, savedAt } = value;
  if (!open || typeof open !== 'object' || typeof savedAt !== 'number') return undefined;
  return {
    savedAt,
    open: Object.fromEntries(
      Object.entries(open).filter(
        (entry): entry is [string, boolean] => typeof entry[1] === 'boolean',
      ),
    ),
  };
}

/** The panels the operator left open or closed. A panel never changed is absent. */
export function readPanelState(owner: PanelOwner): Record<string, boolean> {
  return readEntry(panelStateKey(owner))?.open ?? {};
}

/** Saves one operator choice and leaves the owner's other panels as they were. */
export function savePanelState(owner: PanelOwner, panel: string, open: boolean): void {
  const key = panelStateKey(owner);
  const saved = readEntry(key);
  const entry: SavedPanels = { savedAt: Date.now(), open: { ...saved?.open, [panel]: open } };
  if (!safeLsSet(key, JSON.stringify(entry)) || saved) return;
  const oldestFirst = safeLsKeys(ownerPrefix(owner))
    .filter((candidate) => candidate !== key)
    .map((candidate) => ({ candidate, savedAt: readEntry(candidate)?.savedAt ?? 0 }))
    .sort((left, right) => left.savedAt - right.savedAt);
  const excess = oldestFirst.length + 1 - MAX_SAVED_PANEL_ENTRIES;
  for (const { candidate } of oldestFirst.slice(0, Math.max(0, excess))) safeLsRemove(candidate);
}
