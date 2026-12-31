// chat-card-shortcuts.ts — Card Focus keys of the cards that open something (`media`, `navigate`).
import type { InteractiveMediaCard, InteractiveNavigateCard } from '@farmslot/protocol';

import {
  type ChatCardUiAction,
  resolveCardTargetUrl,
  resolveMediaCardScope,
  resolveMediaItemUrl,
} from './chat-interactive-cards.js';

/** `o` opens the card or its first entry, `1` to `9` that entry. */
export function resolveOpenCardShortcut(
  gatewayUrl: string,
  card: InteractiveMediaCard | InteractiveNavigateCard,
  data: string,
): ChatCardUiAction | undefined {
  const opensFirst = data === 'o' || data === 'O';
  if (!opensFirst && !/^[1-9]$/.test(data)) return undefined;
  const index = opensFirst ? 0 : Number(data) - 1;
  if (card.kind === 'navigate') {
    const link = card.links[index];
    if (!link) return undefined;
    const url = resolveCardTargetUrl(gatewayUrl, link.target);
    return { type: 'navigate-open', url, label: link.label, linkIndex: index };
  }
  if (opensFirst && card.openTarget) {
    const url = resolveCardTargetUrl(gatewayUrl, card.openTarget);
    return { type: 'media-open', url, label: card.title };
  }
  const item = card.items[index];
  if (!item) return undefined;
  const url = resolveMediaItemUrl(gatewayUrl, item, resolveMediaCardScope(card));
  return opensFirst
    ? { type: 'media-open', url, label: card.title }
    : { type: 'media-open', url, label: item.label, itemIndex: index };
}
