/**
 * Apply the saved pane order. Panes without a saved position keep their natural
 * order and come first, so a newly opened pane is never pushed past layout capacity.
 */
export function orderPaneItems<T>(
  items: readonly T[],
  order: readonly string[],
  key: (item: T) => string,
): T[] {
  const rank = new Map(order.map((k, index) => [k, index]));
  return items
    .map((item, index) => ({ item, index, rank: rank.get(key(item)) ?? -1 }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ item }) => item);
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
