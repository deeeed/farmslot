/**
 * At most one inline evidence player is mounted across every AC card, so scrolling many clip-backed
 * cards never holds more than one hardware video decoder. Keys name a player slot: an AC's sub-clip
 * (`clip:<claimId>`) or a captured Before, After or proof video (`media:<claimId>:<role>`).
 */
export type InlineClipEvent =
  /** The reviewer tapped Play on a card: it takes the decoder. */
  | { type: 'activate'; key: string }
  /** An AC was focused from the story strip; a clip-backed AC takes the decoder. */
  | { type: 'focus'; key: string | null }
  /** A player stopped being shown (card filtered out, media changed): free its decoder. */
  | { type: 'release'; key: string }
  /** Fullscreen takes over playback: free whichever inline player holds the decoder. */
  | { type: 'clear' };

export function reduceActiveInlineClip(
  current: string | null,
  event: InlineClipEvent,
): string | null {
  switch (event.type) {
    case 'activate':
      return event.key;
    case 'focus':
      return event.key ?? current;
    case 'release':
      return current === event.key ? null : current;
    case 'clear':
      return null;
  }
}

export function inlineClipKey(claimId: string): string {
  return `clip:${claimId}`;
}

export function inlineMediaKey(claimId: string, role: 'before' | 'after' | 'proof'): string {
  return `media:${claimId}:${role}`;
}

/** The Before/After side of an AC's pair that holds the inline decoder, if any. */
export function pairVideoSide(
  activeKey: string | null,
  claimId: string,
): 'before' | 'after' | null {
  if (activeKey === inlineMediaKey(claimId, 'before')) return 'before';
  if (activeKey === inlineMediaKey(claimId, 'after')) return 'after';
  return null;
}
