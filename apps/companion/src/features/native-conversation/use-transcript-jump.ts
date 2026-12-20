import type { FlashListRef } from '@shopify/flash-list';
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';

import {
  buildNativeHistoryWindowSummary,
  type NativeConversationState,
  nativeHistoryJumpLoad,
  type NativeTimelineRow,
} from '@farmslot/protocol/client-cache';

import type { NativeTranscriptItem } from '../../lib/native-conversation';

/** Share of the list above a row that was jumped to. */
const JUMP_POSITION = 0.15;

/** The row that shows a journal sequence: its own, or the one before an event without a row. */
export function transcriptRowFor(rows: readonly NativeTimelineRow[], sequence: number) {
  let nearest: Extract<NativeTimelineRow, { kind: 'entry' }> | undefined;
  for (const row of rows) {
    if (row.kind !== 'entry') continue;
    if (nearest && row.key > sequence) break;
    nearest = row;
  }
  return nearest;
}

/** The cell that shows an entry, or the quiet-turn pill that has it folded away. */
export function transcriptCellFor(items: readonly NativeTranscriptItem[], entryKey: number) {
  const index = items.findIndex((item) => item.kind === 'entry' && item.key === entryKey);
  if (index >= 0) return { index };
  const pill = items.findIndex(
    (item) => item.kind === 'quiet-turn' && item.entries.some(({ key }) => key === entryKey),
  );
  const item = items[pill];
  return item?.kind === 'quiet-turn' ? { index: pill, quietTurn: item.turnKey } : undefined;
}

function jumpLoad(history: NativeConversationState, sequence: number) {
  return nativeHistoryJumpLoad(
    buildNativeHistoryWindowSummary(history),
    sequence,
    history.data?.openingPrompt?.sequence,
  );
}

/**
 * Jumps to a place in the session: opens what hides it and loads its history when needed. The start
 * takes one page; `cancelLoad` stops a longer load and the jump that waits for it.
 */
export function useTranscriptJump(params: {
  listRef: RefObject<FlashListRef<NativeTranscriptItem> | null>;
  scope: string;
  rows: readonly NativeTimelineRow[];
  items: readonly NativeTranscriptItem[];
  history: NativeConversationState;
  leaveEnd: () => void;
  openFold: (fold: number) => void;
  openQuietTurn: (turnKey: string) => void;
  loadStartWindow: () => void;
  loadFromStart: () => void;
  cancelEarlierLoad: () => void;
}) {
  const ref = useRef(params);
  ref.current = params;
  const [wanted, setWanted] = useState<{ sequence: number; scope: string; loading: boolean }>();

  useEffect(() => {
    if (!wanted || wanted.scope !== params.scope) return;
    const { rows, items, history, openFold, openQuietTurn } = ref.current;
    const load = jumpLoad(history, wanted.sequence);
    // A long load shows its pages as they come, so the jump ends once its own is here.
    if (load && history.loadingEarlier) return;
    if (load && history.earlierError && wanted.loading) return setWanted(undefined);
    // The page that just arrived was already on its way; the jump needs the rest.
    if (load === 'window') return ref.current.loadStartWindow();
    if (load) return ref.current.loadFromStart();
    const row = transcriptRowFor(rows, wanted.sequence);
    const cell = row && transcriptCellFor(items, row.key);
    if (row && !cell && row.fold !== undefined) return openFold(row.fold);
    if (cell?.quietTurn !== undefined) return openQuietTurn(cell.quietTurn);
    setWanted(undefined);
    if (!cell) return;
    // The cells just opened or loaded are in the list after this frame.
    // Nothing cancels it: settling the jump renders again before the frame comes.
    requestAnimationFrame(() => {
      if (ref.current.scope !== wanted.scope) return;
      // A list still at the end while its page loaded follows the end again, and would return there.
      ref.current.leaveEnd();
      ref.current.listRef.current
        ?.scrollToIndex({ index: cell.index, animated: false, viewPosition: JUMP_POSITION })
        .catch((error: unknown) => {
          // The list was replaced while it scrolled; the reader stays where they are.
          console.warn('[native-conversation] jump not finished:', error);
        });
    });
  }, [wanted, params.scope, params.items, params.history]);

  const jumpTo = useCallback((sequence: number) => {
    const { history, scope, leaveEnd, loadStartWindow, loadFromStart } = ref.current;
    const load = jumpLoad(history, sequence);
    leaveEnd();
    if (load === 'window') loadStartWindow();
    else if (load) loadFromStart();
    setWanted({ sequence, scope, loading: Boolean(load) });
  }, []);
  const cancelLoad = useCallback(() => {
    setWanted(undefined);
    ref.current.cancelEarlierLoad();
  }, []);
  return { jumpTo, cancelLoad };
}
