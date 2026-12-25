import { createContext, type ReactNode, useMemo } from 'react';

import type { ConversationArtifactItem } from '../../../lib/native-artifacts';

/**
 * The conversation's cards for the Live Plan sheet. A context, not header props: only the open
 * sheet reads it, so streaming never re-renders the header.
 */
export const LivePlanCardsContext = createContext<{
  cards: readonly ConversationArtifactItem[];
  /** Scrolls the chat to a card, where it is answered. */
  onSelect?: (item: ConversationArtifactItem) => void;
}>({ cards: [] });

export function LivePlanCardsProvider({
  cards,
  onSelect,
  children,
}: {
  cards: readonly ConversationArtifactItem[];
  onSelect: (item: ConversationArtifactItem) => void;
  children: ReactNode;
}) {
  const value = useMemo(() => ({ cards, onSelect }), [cards, onSelect]);
  return <LivePlanCardsContext.Provider value={value}>{children}</LivePlanCardsContext.Provider>;
}
