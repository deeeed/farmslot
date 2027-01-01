import { createContext, type ReactNode, useMemo } from 'react';

import type { NativeSessionEvent } from '@farmslot/protocol';

import type { ConversationArtifactItem } from '../../../lib/native-artifacts';

/**
 * The conversation's cards and live pending requests for the Live Plan sheet. A context, not
 * header props: only the open sheet reads it, so streaming never re-renders the header.
 */
export const LivePlanCardsContext = createContext<{
  cards: readonly ConversationArtifactItem[];
  /** Live pending requests from the open conversation snapshot; absent when only cards are provided. */
  pendingRequests?: readonly NativeSessionEvent[];
  /** Count of pending requests omitted from stream metadata due to byte limits. */
  pendingRequestsOmitted?: number;
  /** Scrolls the chat to a card, where it is answered. */
  onSelect?: (item: ConversationArtifactItem) => void;
}>({ cards: [] });

export function LivePlanCardsProvider({
  cards,
  pendingRequests,
  pendingRequestsOmitted,
  onSelect,
  children,
}: {
  cards: readonly ConversationArtifactItem[];
  pendingRequests?: readonly NativeSessionEvent[];
  pendingRequestsOmitted?: number;
  onSelect: (item: ConversationArtifactItem) => void;
  children: ReactNode;
}) {
  const value = useMemo(
    () => ({ cards, pendingRequests, pendingRequestsOmitted, onSelect }),
    [cards, pendingRequests, pendingRequestsOmitted, onSelect],
  );
  return <LivePlanCardsContext.Provider value={value}>{children}</LivePlanCardsContext.Provider>;
}
