import { safeLsGet, safeLsKeys, safeLsRemove, safeLsSet } from './storage.js';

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

function ownerPrefix(owner: PanelOwner, scope: string): string {
  return `farmslot:workbench:v1:${scope}:${owner.kind}:`;
}

export function panelOwnerId(owner: PanelOwner): string {
  return owner.kind === 'slot' ? owner.slotId : `${owner.executionNodeId}:${owner.sessionId}`;
}

export function panelStateKey(owner: PanelOwner, scope: string): string {
  return `${ownerPrefix(owner, scope)}${panelOwnerId(owner)}`;
}

/** Choices made before anyone was known to own them, kept for the first owner to appear. */
const unowned = new Map<string, { owner: PanelOwner; open: Record<string, boolean> }>();

/** Choices this browser refused to store, by key, so they last until the page reloads. */
const unstored = new Map<string, Record<string, boolean>>();

function savedPanels(key: string): Record<string, boolean> {
  return { ...readEntry(key)?.open, ...unstored.get(key) };
}

function adoptUnowned(scope: string): void {
  const waiting = [...unowned.values()];
  unowned.clear();
  for (const { owner, open } of waiting) writeEntry(owner, open, scope);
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
export function readPanelState(
  owner: PanelOwner,
  scope: string | undefined,
): Record<string, boolean> {
  if (!scope) return unowned.get(`${owner.kind}:${panelOwnerId(owner)}`)?.open ?? {};
  adoptUnowned(scope);
  return savedPanels(panelStateKey(owner, scope));
}

/** Saves one operator choice and leaves the owner's other panels as they were. */
export function savePanelState(
  owner: PanelOwner,
  panel: string,
  open: boolean,
  scope: string | undefined,
): void {
  if (!scope) {
    const id = `${owner.kind}:${panelOwnerId(owner)}`;
    unowned.set(id, { owner, open: { ...unowned.get(id)?.open, [panel]: open } });
    return;
  }
  adoptUnowned(scope);
  writeEntry(owner, { [panel]: open }, scope);
}

function writeEntry(owner: PanelOwner, changes: Record<string, boolean>, scope: string): void {
  const key = panelStateKey(owner, scope);
  const isNew = !readEntry(key);
  const entry: SavedPanels = { savedAt: Date.now(), open: { ...savedPanels(key), ...changes } };
  if (!safeLsSet(key, JSON.stringify(entry))) {
    // Only the refused changes: another tab may still save the other panels.
    unstored.set(key, { ...unstored.get(key), ...changes });
    return;
  }
  unstored.delete(key);
  if (!isNew) return;
  const oldestFirst = safeLsKeys(ownerPrefix(owner, scope))
    .filter((candidate) => candidate !== key)
    .map((candidate) => ({ candidate, savedAt: readEntry(candidate)?.savedAt ?? 0 }))
    .sort((left, right) => left.savedAt - right.savedAt);
  const excess = oldestFirst.length + 1 - MAX_SAVED_PANEL_ENTRIES;
  for (const { candidate } of oldestFirst.slice(0, Math.max(0, excess))) safeLsRemove(candidate);
}
