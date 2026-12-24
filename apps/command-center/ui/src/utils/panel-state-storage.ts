import { safeLsGet, safeLsKeys, safeLsRemove, safeLsSet } from './storage.js';

/** Open panels are remembered for this many slots, and separately for as many sessions and runs. */
export const MAX_SAVED_PANEL_ENTRIES = 50;

/** The slot, session or run whose panels are saved. */
export type PanelOwner =
  | { kind: 'slot'; slotId: string }
  | { kind: 'native'; executionNodeId: string; sessionId: string }
  | { kind: 'run'; runId: string };

/** The layouts of a screen that keep their own tabs. */
export type WorkbenchLayout = 'workbench' | 'ide';

/** What one screen shows for an owner. An absent part was never chosen. */
interface PanelChoices {
  open: Record<string, boolean>;
  /** The tabs of the workbench, checked by its own reader. */
  workbench?: unknown;
  /** The same for the IDE layout of a slot. */
  ide?: unknown;
  /** The agent context a slot shows; empty for its first one. */
  contextId?: string;
}

interface SavedPanels extends PanelChoices {
  savedAt: number;
}

function ownerPrefix(owner: PanelOwner, scope: string): string {
  return `farmslot:workbench:v1:${scope}:${owner.kind}:`;
}

export function panelOwnerId(owner: PanelOwner): string {
  if (owner.kind === 'slot') return owner.slotId;
  return owner.kind === 'run' ? owner.runId : `${owner.executionNodeId}:${owner.sessionId}`;
}

export function panelStateKey(owner: PanelOwner, scope: string): string {
  return `${ownerPrefix(owner, scope)}${panelOwnerId(owner)}`;
}

/** Choices made before anyone was known to own them, kept for the first owner to appear. */
const unowned = new Map<string, { owner: PanelOwner; choices: PanelChoices }>();

/** Choices this browser refused to store, by key, so they last until the page reloads. */
const unstored = new Map<string, PanelChoices>();

function merged(
  base: PanelChoices | undefined,
  changes: Partial<PanelChoices> | undefined,
): PanelChoices {
  const workbench = changes?.workbench ?? base?.workbench;
  const ide = changes?.ide ?? base?.ide;
  const contextId = changes?.contextId ?? base?.contextId;
  return {
    open: { ...base?.open, ...changes?.open },
    ...(workbench === undefined ? {} : { workbench }),
    ...(ide === undefined ? {} : { ide }),
    ...(contextId === undefined ? {} : { contextId }),
  };
}

function savedPanels(key: string): PanelChoices {
  return merged(readEntry(key), unstored.get(key));
}

function adoptUnowned(scope: string): void {
  const waiting = [...unowned.values()];
  unowned.clear();
  for (const { owner, choices } of waiting) writeEntry(owner, choices, scope);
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
    ...('workbench' in value ? { workbench: value.workbench } : {}),
    ...('ide' in value ? { ide: value.ide } : {}),
    ...('contextId' in value && typeof value.contextId === 'string'
      ? { contextId: value.contextId }
      : {}),
  };
}

function readChoices(owner: PanelOwner, scope: string | undefined): PanelChoices {
  if (!scope) return merged(unowned.get(`${owner.kind}:${panelOwnerId(owner)}`)?.choices, {});
  adoptUnowned(scope);
  return savedPanels(panelStateKey(owner, scope));
}

function saveChoices(
  owner: PanelOwner,
  changes: Partial<PanelChoices>,
  scope: string | undefined,
): void {
  if (!scope) {
    const id = `${owner.kind}:${panelOwnerId(owner)}`;
    unowned.set(id, { owner, choices: merged(unowned.get(id)?.choices, changes) });
    return;
  }
  adoptUnowned(scope);
  writeEntry(owner, changes, scope);
}

/** The panels the operator left open or closed. A panel never changed is absent. */
export function readPanelState(
  owner: PanelOwner,
  scope: string | undefined,
): Record<string, boolean> {
  return readChoices(owner, scope).open;
}

/** Saves one operator choice and leaves the owner's other panels as they were. */
export function savePanelState(
  owner: PanelOwner,
  panel: string,
  open: boolean,
  scope: string | undefined,
): void {
  saveChoices(owner, { open: { [panel]: open } }, scope);
}

/** The workbench the operator left for this owner, as stored. */
export function readSavedWorkbench(
  owner: PanelOwner,
  scope: string | undefined,
  layout: WorkbenchLayout = 'workbench',
): unknown {
  return readChoices(owner, scope)[layout];
}

export function saveWorkbench(
  owner: PanelOwner,
  workbench: object,
  scope: string | undefined,
  layout: WorkbenchLayout = 'workbench',
): void {
  saveChoices(owner, { [layout]: workbench }, scope);
}

/** The agent context the operator chose for a slot, or empty. */
export function readSavedContext(owner: PanelOwner, scope: string | undefined): string {
  return readChoices(owner, scope).contextId ?? '';
}

export function saveSavedContext(
  owner: PanelOwner,
  contextId: string,
  scope: string | undefined,
): void {
  saveChoices(owner, { contextId }, scope);
}

function writeEntry(owner: PanelOwner, changes: Partial<PanelChoices>, scope: string): void {
  const key = panelStateKey(owner, scope);
  const isNew = !readEntry(key);
  const entry: SavedPanels = { savedAt: Date.now(), ...merged(savedPanels(key), changes) };
  if (!safeLsSet(key, JSON.stringify(entry))) {
    // Only the refused changes: another tab may still save the other panels.
    unstored.set(key, merged(unstored.get(key), changes));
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
