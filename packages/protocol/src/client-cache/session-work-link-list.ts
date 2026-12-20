// ADR-079 section 4: one filter, search and newest-first order for every linked-work list.
import type { DropItem } from '../rpc/clip.js';

import type { SessionWorkLinkItem, SessionWorkLinkKind } from './session-control-plane-view.js';

export type SessionWorkLinkFilter = 'all' | SessionWorkLinkKind;

/** Kinds in list order, with their filter chip labels. */
const KIND_LABELS = [
  ['drop', 'Drops'],
  ['pr', 'PRs'],
  ['ticket', 'Tickets'],
  ['run', 'Runs'],
] as const satisfies readonly (readonly [SessionWorkLinkKind, string])[];

/** Length of the short id a row shows. A shorter word must be the whole id: `7` is in most ids. */
const SHORT_ID = 8;

/** Lists shorter than this need no search field. */
export const SESSION_WORK_LINK_SEARCH_MIN = 6;

export interface SessionWorkLinkList<T extends SessionWorkLinkItem> {
  /** `All` plus each linked kind. Counts follow the search, so a chip says what it will show. */
  filters: { value: SessionWorkLinkFilter; label: string; count: number }[];
  /** The applied filter: `all` once the chosen kind has no links left. */
  filter: SessionWorkLinkFilter;
  rows: T[];
}

/**
 * Links are stored in the order they were attached, so each kind is reversed. Drops found in the
 * drop list then sort by the revision their row shows the age of; the rest keep their place.
 */
function newestFirst<T extends SessionWorkLinkItem>(
  items: readonly T[],
  drops: readonly DropItem[] | undefined,
): T[] {
  const revisedAt = new Map<string, number>();
  const note = (ref: string | undefined, drop: DropItem) => {
    const at = Date.parse(drop.updatedAt ?? drop.createdAt);
    if (ref && !revisedAt.has(ref) && Number.isFinite(at)) revisedAt.set(ref, at);
  };
  for (const drop of drops ?? []) note(drop.id, drop);
  for (const drop of drops ?? []) note(drop.slug, drop);
  const at = (item: T) => (item.kind === 'drop' ? revisedAt.get(item.id) : undefined);
  const ordered = KIND_LABELS.flatMap(([kind]) =>
    items.filter((item) => item.kind === kind).reverse(),
  );
  const dated = ordered
    .filter((item) => at(item) !== undefined)
    .sort((a, b) => (at(b) ?? 0) - (at(a) ?? 0));
  let next = 0;
  return ordered.map((item) => (at(item) === undefined ? item : (dated[next++] ?? item)));
}

/** Rows for a linked-work list. Every search word must match the label, kind badge or id. */
export function sessionWorkLinkList<T extends SessionWorkLinkItem>(
  items: readonly T[],
  options: { drops?: readonly DropItem[]; filter?: SessionWorkLinkFilter; query?: string } = {},
): SessionWorkLinkList<T> {
  const words = (options.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const found = newestFirst(items, options.drops).filter((item) => {
    const text = `${item.label} ${item.badge ?? ''}`.toLowerCase();
    const id = item.id.toLowerCase();
    return words.every(
      (word) =>
        text.includes(word) || id === word || (word.length >= SHORT_ID && id.includes(word)),
    );
  });
  const kinds = KIND_LABELS.filter(([kind]) => items.some((item) => item.kind === kind));
  const filter = kinds.find(([kind]) => kind === options.filter)?.[0] ?? 'all';
  return {
    filters: [
      { value: 'all', label: 'All', count: found.length },
      ...kinds.map(([value, label]) => ({
        value,
        label,
        count: found.filter((item) => item.kind === value).length,
      })),
    ],
    filter,
    rows: filter === 'all' ? found : found.filter((item) => item.kind === filter),
  };
}
