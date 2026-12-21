import type { FlashListRef } from '@shopify/flash-list';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { PendingDecision } from '@farmslot/protocol';

import { useCollapsibleHeaderScroll } from '../../components/use-collapsible-header-scroll';

/** Inbox list scroll, its collapsible search sub-bar, and the jump-to-top/bottom actions. */
export function useInboxScroll(params: {
  searchQuery: string;
  showSearchBar: boolean;
  rowCount: number;
}) {
  const { searchQuery, showSearchBar, rowCount } = params;
  const listRef = useRef<FlashListRef<PendingDecision>>(null);
  const [measuredSubBarHeight, setMeasuredSubBarHeight] = useState(52);
  const subBarOverlay = showSearchBar && rowCount > 0;
  const collapsibleScroll = useCollapsibleHeaderScroll({
    subBarHeight: subBarOverlay ? measuredSubBarHeight : 0,
    searchQuery,
  });
  const { reset } = collapsibleScroll;

  useEffect(() => {
    if (rowCount === 0) reset();
  }, [reset, rowCount]);

  const scrollToTop = useCallback(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: true });
  }, []);

  const scrollToBottom = useCallback(() => {
    listRef.current?.scrollToEnd({ animated: true });
  }, []);

  return {
    collapsibleScroll,
    listRef,
    measuredSubBarHeight,
    scrollToBottom,
    scrollToTop,
    setMeasuredSubBarHeight,
    subBarOverlay,
  };
}
