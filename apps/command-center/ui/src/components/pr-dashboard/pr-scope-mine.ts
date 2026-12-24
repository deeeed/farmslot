import type { MineScope } from '@farmslot/protocol';

import { safeLsGet, safeLsSet } from '../../utils/storage.js';

/** The part of "Mine" this browser keeps; the taken-over PRs live with the person's preferences. */
export type SavedMineScope = Pick<MineScope, 'logins' | 'includeRunOwned'>;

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

function readSaved(key: string): Partial<Record<keyof MineScope, unknown>> | null {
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
  };
}

export function saveMineScope(key: string, scope: SavedMineScope): void {
  // Taken-over PRs that were not handed to the gateway yet must survive this write.
  const adopted = key === MINE_SCOPE_KEY ? browserAdopted() : [];
  safeLsSet(
    key,
    JSON.stringify({
      logins: normalizeLogins(scope.logins),
      includeRunOwned: scope.includeRunOwned,
      ...(adopted.length ? { adopted } : {}),
    }),
  );
}

/** Taken-over PRs this browser kept before the gateway did. */
export function browserAdopted(): string[] {
  const adopted = readSaved(MINE_SCOPE_KEY)?.adopted;
  return Array.isArray(adopted) ? adopted.map((item) => String(item).toLowerCase()) : [];
}

/** The gateway has them now. */
export function forgetBrowserAdopted(): void {
  const { adopted, ...rest } = readSaved(MINE_SCOPE_KEY) ?? {};
  if (adopted !== undefined) safeLsSet(MINE_SCOPE_KEY, JSON.stringify(rest));
}

export function describeMineScope(scope: MineScope): string {
  const who = scope.logins.length ? scope.logins.map((l) => `@${l}`).join(', ') : 'no logins';
  const runs = scope.viewer
    ? 'PRs your runs created or you requested work on'
    : 'PRs farmslot created';
  const base = scope.includeRunOwned ? `${who} + ${runs}` : who;
  return scope.adopted.length ? `${base} + ${scope.adopted.length} taken over` : base;
}
