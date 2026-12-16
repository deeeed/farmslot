/**
 * Apply the saved pane order. Panes without a saved position keep their natural
 * order and come first, so a newly opened pane is never pushed past layout capacity.
 * Items for which `fixedSequence` is true keep their relative natural order (the
 * Sessions URL owns the order of chat panes); the saved order only places them
 * among the other panes.
 */
export function orderPaneItems<T>(
  items: readonly T[],
  order: readonly string[],
  key: (item: T) => string,
  fixedSequence: (item: T) => boolean = () => false,
): T[] {
  const rank = new Map(order.map((k, index) => [k, index]));
  const ranked = items
    .map((item, index) => ({ item, index, rank: rank.get(key(item)) ?? -1 }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ item }) => item);
  const sequence = items.filter(fixedSequence);
  let next = 0;
  return ranked.map((item) => (fixedSequence(item) ? sequence[next++] : item));
}

/** Sort `items` by their key's position in `keys`; unknown keys keep their order at the end. */
export function sortByKeys<T>(
  items: readonly T[],
  keys: readonly string[],
  key: (item: T) => string,
): T[] {
  const rank = new Map(keys.map((k, index) => [k, index]));
  return items
    .map((item, index) => ({ item, index, rank: rank.get(key(item)) ?? keys.length }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ item }) => item);
}

/**
 * DOM order for live panes: the order each pane was first rendered in. Reordering only
 * changes CSS \`order\`, so a live chat or terminal is never moved in the DOM (a move
 * disconnects and reconnects its stream).
 */
export function stableMountOrder(previous: readonly string[], keys: readonly string[]): string[] {
  const live = new Set(keys);
  const kept = previous.filter((k) => live.has(k));
  const seen = new Set(kept);
  return [...kept, ...keys.filter((k) => !seen.has(k))];
}

/** Move `from` into the position currently held by `to`. */
export function movePaneKey(keys: readonly string[], from: string, to: string): string[] {
  const fromIndex = keys.indexOf(from);
  const toIndex = keys.indexOf(to);
  if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return [...keys];
  const next = keys.filter((k) => k !== from);
  next.splice(toIndex, 0, from);
  return next;
}

/** Keyboard and button fallback: shift one pane earlier (-1) or later (+1). */
export function shiftPaneKey(keys: readonly string[], key: string, delta: -1 | 1): string[] {
  const index = keys.indexOf(key);
  const target = keys[index + delta];
  return index < 0 || target === undefined ? [...keys] : movePaneKey(keys, key, target);
}

export function parsePaneOrder(raw: string | null): string[] {
  if (!raw) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  return [...new Set(parsed.filter((k): k is string => typeof k === 'string' && k.length > 0))];
}
