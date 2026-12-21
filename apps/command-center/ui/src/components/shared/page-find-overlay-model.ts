// What the find-on-page bar counts, says and does with a key. Pure: the bar walks the page.

/** More matches than this are not worth stepping through; the count says so. */
export const MAX_FIND_MATCHES = 1000;

export type FindDirection = 1 | -1;

/** Where `query` starts in `text`, ignoring case, without overlaps. */
export function textMatchOffsets(text: string, query: string): number[] {
  if (!query) return [];
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  return [...text.matchAll(pattern)].map((match) => match.index);
}

/** The match after or before `index`, wrapping round. The first or last when none is current. */
export function stepMatch(index: number, count: number, direction: FindDirection): number {
  if (count === 0) return -1;
  if (index < 0) return direction === 1 ? 0 : count - 1;
  return (index + direction + count) % count;
}

export function matchCountLabel(query: string, index: number, count: number): string {
  if (!query) return '';
  if (count === 0) return '0 matches';
  const total = count >= MAX_FIND_MATCHES ? `${MAX_FIND_MATCHES}+` : `${count}`;
  return `${index + 1} / ${total}`;
}

export type FindBarKeyAction = 'next' | 'previous' | 'close' | null;

/** A key pressed in the bar's own field. Cmd+G and Cmd+Shift+G arrive as page shortcuts. */
export function findBarKeyAction(event: {
  key: string;
  shiftKey?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
}): FindBarKeyAction {
  if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return null;
  if (event.key === 'Enter') return event.shiftKey ? 'previous' : 'next';
  if (event.key === 'Escape' && !event.shiftKey) return 'close';
  return null;
}
