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
  /** Matching drop links without a listed drop, shown folded away from `rows`. */
  folded?: {
    label: string;
    /** The drop list is loaded and lacks them; otherwise it has not loaded and they still count. */
    expired: boolean;
    rows: T[];
  };
}

/**
 * Links are stored in the order they were attached, so each kind is reversed, except PRs, which
 * come in pill order. Listed drops then sort by the revision their row shows the age of.
 */
function newestFirst<T extends SessionWorkLinkItem>(
  items: readonly T[],
  listed: ReadonlyMap<string, DropItem> | undefined,
): T[] {
  const revisedAt = (item: T) => {
    const drop = listed?.get(item.id);
    return (drop && Date.parse(drop.updatedAt ?? drop.createdAt)) || 0;
  };
  return KIND_LABELS.flatMap(([kind]) => {
    const rows = items.filter((item) => item.kind === kind);
    if (kind === 'pr') return rows;
    rows.reverse();
    return kind === 'drop' ? rows.sort((a, b) => revisedAt(b) - revisedAt(a)) : rows;
  });
}

/** Drops by id and slug; an id wins over another drop's slug. */
function dropsByRef(drops: readonly DropItem[]): Map<string, DropItem> {
  const bySlug = drops.flatMap((drop) => (drop.slug ? [[drop.slug, drop] as const] : []));
  return new Map([...bySlug, ...drops.map((drop) => [drop.id, drop] as const)]);
}

function foldedDrops<T>(rows: T[], expired: boolean) {
  const drops = `${expired ? 'expired ' : ''}${rows.length === 1 ? 'drop' : 'drops'}`;
  return { label: `${rows.length} ${drops}${expired ? '' : ', titles not loaded'}`, expired, rows };
}

/** Rows for a linked-work list. Every search word must match the label, kind badge or id. */
export function sessionWorkLinkList<T extends SessionWorkLinkItem>(
  items: readonly T[],
  options: { drops?: readonly DropItem[]; filter?: SessionWorkLinkFilter; query?: string } = {},
): SessionWorkLinkList<T> {
  const words = (options.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const listed = options.drops && dropsByRef(options.drops);
  const isListed = (item: T) => item.kind !== 'drop' || Boolean(listed?.has(item.id));
  const matching = newestFirst(items, listed).filter((item) => {
    const text = `${item.label} ${item.badge ?? ''}`.toLowerCase();
    const id = item.id.toLowerCase();
    return words.every(
      (word) =>
        text.includes(word) || id === word || (word.length >= SHORT_ID && id.includes(word)),
    );
  });
  const found = matching.filter(isListed);
  const counted = listed ? found : matching;
  const kinds = KIND_LABELS.filter(([kind]) => items.some((item) => item.kind === kind));
  const filter = kinds.find(([kind]) => kind === options.filter)?.[0] ?? 'all';
  const unlisted =
    filter === 'all' || filter === 'drop' ? matching.filter((item) => !isListed(item)) : [];
  return {
    filters: [
      { value: 'all', label: 'All', count: counted.length },
      ...kinds.map(([value, label]) => ({
        value,
        label,
        count: counted.filter((item) => item.kind === value).length,
      })),
    ],
    filter,
    rows: filter === 'all' ? found : found.filter((item) => item.kind === filter),
    ...(unlisted.length ? { folded: foldedDrops(unlisted, Boolean(listed)) } : {}),
  };
}
