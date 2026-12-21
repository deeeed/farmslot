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

/**
 * Only a chat-only grid reorders: its order is the canonical \`nativePanes\` Sessions URL
 * order, so a move is a new history entry and copied links and Back/Forward keep it.
 * Terminal panes are not in the URL, so a mixed grid would drift from the shared link.
 */
export function chatOnlyReorderable(paneTypes: readonly string[]): boolean {
  return paneTypes.length > 1 && paneTypes.every((type) => type === 'native');
}

/**
 * The one pane that shows secondary chrome (Quick Asks, tmux helpers): the expanded pane, else
 * the pane the operator last clicked or focused while it is still shown, else the first one.
 */
export function resolveFocusedPane(
  visible: readonly string[],
  focused: string | null,
  expanded: string | null,
): string | undefined {
  if (expanded) return expanded;
  return focused && visible.includes(focused) ? focused : visible[0];
}
