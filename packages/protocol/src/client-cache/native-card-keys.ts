import { INTERACTIVE_CARD_FENCE_TAG, parseInteractiveCards } from '../interactive-cards.js';

import type { NativeTimelineEntry } from './native-history.js';

const NO_CARDS: readonly string[] = [];
const cardHashes = new WeakMap<NativeTimelineEntry, { text: string; hashes: readonly string[] }>();
const cardKeys = new WeakMap<NativeTimelineEntry, readonly string[]>();

/** 53-bit cyrb53 as 14 hex digits. Names a card; it is not a security boundary. */
function hash53(text: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(16).padStart(14, '0');
}

/** One hash per card: its turn and exactly what its fence holds. */
function hashesOf(entry: NativeTimelineEntry, previous?: NativeTimelineEntry): readonly string[] {
  if (entry.kind !== 'assistant') return NO_CARDS;
  const cached = cardHashes.get(entry) ?? (previous && cardHashes.get(previous));
  let hashes = NO_CARDS;
  if (cached?.text === entry.text) hashes = cached.hashes;
  else if (entry.text.includes(INTERACTIVE_CARD_FENCE_TAG)) {
    const { generation, commandId } = entry.event;
    hashes = parseInteractiveCards(entry.text).flatMap((segment) =>
      segment.type === 'card'
        ? [hash53(JSON.stringify([generation, commandId ?? null, segment.source]))]
        : [],
    );
  }
  cardHashes.set(entry, { text: entry.text, hashes });
  return hashes;
}

function numbered(hashes: readonly string[], places: Map<string, number>): readonly string[] {
  if (!hashes.length) return NO_CARDS;
  return hashes.map((hash) => {
    const place = places.get(hash) ?? 0;
    places.set(hash, place + 1);
    return `${hash}:${place}`;
  });
}

/** Keys the cards of a whole timeline; `previous` is each entry's last build, to reuse its hashes. */
export function assignCardKeys(
  entries: readonly NativeTimelineEntry[],
  previous: ReadonlyMap<number, NativeTimelineEntry>,
): void {
  const places = new Map<string, number>();
  for (const entry of entries)
    cardKeys.set(entry, numbered(hashesOf(entry, previous.get(entry.key)), places));
}

/**
 * The keys of an entry's cards, in order: `<hash of the turn and the card>:<its place among
 * identical cards in that turn>`. Taken from content, because sequences change with the view: the
 * live conversation joins text deltas that a history page keeps apart.
 */
export function interactiveCardKeys(entry: NativeTimelineEntry): readonly string[] {
  return cardKeys.get(entry) ?? numbered(hashesOf(entry), new Map());
}

export function sameCardKeys(a: NativeTimelineEntry, b: NativeTimelineEntry): boolean {
  const keys = interactiveCardKeys(b);
  return interactiveCardKeys(a).every((key, index) => key === keys[index]);
}
