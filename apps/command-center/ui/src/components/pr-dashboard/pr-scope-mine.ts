import { isAdoptedPRList, type MineScope } from '@farmslot/protocol';

import { safeLsGet, safeLsSet } from '../../utils/storage.js';

/** The part of "Mine" this browser keeps; the taken-over PRs live with the person's preferences. */
export interface SavedMineScope extends Pick<MineScope, 'logins' | 'includeRunOwned'> {
  /** This person said the PRs this browser kept are not theirs, so the page stops asking. */
  declinedBrowserPRs?: boolean;
}

const MINE_SCOPE_KEY = 'farmslot:pr-mine-scope';

export function normalizeLogins(logins: readonly string[]): string[] {
  return [
    ...new Set(logins.map((login) => login.trim().replace(/^@/, '').toLowerCase()).filter(Boolean)),
  ];
}

export function parseLoginList(text: string): string[] {
  return normalizeLogins(text.split(/[\s,]+/));
}

/**
 * Where the choice is kept. Without GitHub sign-in it belongs to the browser. With it, each
 * signed-in person has their own, so nobody inherits another viewer's logins.
 */
export function mineScopeKey(person?: string): string {
  return person ? `${MINE_SCOPE_KEY}:${person}` : MINE_SCOPE_KEY;
}

function readSaved(key: string): Partial<Record<'adopted' | keyof SavedMineScope, unknown>> | null {
  const raw = safeLsGet(key);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? parsed : null;
  } catch {
    // A hand-edited or pre-schema value: fall back to the default rather than
    // rendering an empty board with no way to recover.
    return null;
  }
}

/** Saved preference, or null when the viewer has not set one yet. */
export function loadMineScope(key: string): SavedMineScope | null {
  const value = readSaved(key);
  if (!value) return null;
  return {
    logins: Array.isArray(value.logins) ? normalizeLogins(value.logins.map(String)) : [],
    includeRunOwned: value.includeRunOwned !== false,
    ...(value.declinedBrowserPRs === true ? { declinedBrowserPRs: true } : {}),
  };
}

export function saveMineScope(key: string, scope: SavedMineScope): void {
  // The taken-over PRs this browser still keeps must survive this write.
  const adopted = key === MINE_SCOPE_KEY ? browserAdopted() : [];
  safeLsSet(
    key,
    JSON.stringify({
      logins: normalizeLogins(scope.logins),
      includeRunOwned: scope.includeRunOwned,
      ...(scope.declinedBrowserPRs ? { declinedBrowserPRs: true } : {}),
      ...(adopted.length ? { adopted } : {}),
    }),
  );
}

/** Taken-over PRs this browser keeps for whoever uses it: the gateway names no person for them. */
export function browserAdopted(): string[] {
  const adopted = readSaved(MINE_SCOPE_KEY)?.adopted;
  return Array.isArray(adopted)
    ? adopted.map((item) => String(item).toLowerCase()).filter((item) => isAdoptedPRList([item]))
    : [];
}

export function saveBrowserAdopted(adopted: readonly string[]): void {
  const { adopted: _, ...rest } = readSaved(MINE_SCOPE_KEY) ?? {};
  const next = JSON.stringify({ ...rest, ...(adopted.length ? { adopted } : {}) });
  if (!safeLsSet(MINE_SCOPE_KEY, next)) throw new Error('this browser refused to store them');
}

export function describeMineScope(scope: MineScope): string {
  const who = scope.logins.length ? scope.logins.map((l) => `@${l}`).join(', ') : 'no logins';
  const runs = scope.viewer
    ? 'PRs your runs created or you requested work on'
    : 'PRs farmslot created';
  const base = scope.includeRunOwned ? `${who} + ${runs}` : who;
  return scope.adopted.length ? `${base} + ${scope.adopted.length} taken over` : base;
}
