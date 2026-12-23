import { type PanelOwner, panelOwnerId } from './panel-state-storage.js';
import { safeLsGet, safeLsKeys, safeLsRemove, safeLsSet } from './storage.js';

/** Files remembered for one slot or session; the scorer's boost ends well before it. */
export const MAX_RECENT_FILES = 30;
/** Slots, and separately sessions, whose recent files are remembered. */
export const MAX_RECENT_OWNERS = 50;

interface SavedRecentFiles {
  savedAt: number;
  /** Paths alone, newest first. */
  paths: string[];
}

function ownerPrefix(owner: PanelOwner, scope: string): string {
  return `farmslot:recent-files:v1:${scope}:${owner.kind}:`;
}

function readEntry(key: string): SavedRecentFiles | undefined {
  const raw = safeLsGet(key);
  if (!raw) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || !('paths' in value) || !('savedAt' in value))
      return undefined;
    const { paths, savedAt } = value;
    if (!Array.isArray(paths) || typeof savedAt !== 'number') return undefined;
    return { savedAt, paths: paths.filter((path) => typeof path === 'string') };
  } catch {
    // Browser-local convenience data: an unreadable entry counts as never saved.
    return undefined;
  }
}

export function readRecentFiles(owner: PanelOwner, scope: string | undefined): string[] {
  return scope ? (readEntry(ownerPrefix(owner, scope) + panelOwnerId(owner))?.paths ?? []) : [];
}

/** Puts a file the operator opened first in its slot's or session's list. */
export function noteRecentFile(owner: PanelOwner, path: string, scope: string | undefined): void {
  if (!scope || !path) return;
  const prefix = ownerPrefix(owner, scope);
  const key = prefix + panelOwnerId(owner);
  const saved = readEntry(key);
  if (saved?.paths[0] === path) return;
  const paths = [path, ...(saved?.paths ?? []).filter((held) => held !== path)];
  const entry: SavedRecentFiles = { savedAt: Date.now(), paths: paths.slice(0, MAX_RECENT_FILES) };
  if (!safeLsSet(key, JSON.stringify(entry)) || saved) return;
  const oldestFirst = safeLsKeys(prefix)
    .filter((candidate) => candidate !== key)
    .map((candidate) => ({ candidate, savedAt: readEntry(candidate)?.savedAt ?? 0 }))
    .sort((left, right) => left.savedAt - right.savedAt);
  const excess = Math.max(0, oldestFirst.length + 1 - MAX_RECENT_OWNERS);
  for (const { candidate } of oldestFirst.slice(0, excess)) safeLsRemove(candidate);
}
