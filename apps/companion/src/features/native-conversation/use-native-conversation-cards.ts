import { type MutableRefObject, useCallback, useEffect, useRef, useState } from 'react';

import {
  type InteractiveCardReceipt,
  type NativeCommandReceipt,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionTargetParams,
  reconcileQueuedCardReceipt,
} from '@farmslot/protocol';

import { getResourceCache } from '../../lib/resource-cache';

import {
  cardReceiptStore,
  type ConversationSnapshot,
  type NativeCardSendOutcome,
} from './native-conversation-controller.types';
import {
  reconcileScopedQueuedReceipts,
  type ScopedReceiptReconciliation,
} from './native-conversation-controller-helpers';

function persistReconciliation(result: ScopedReceiptReconciliation): void {
  for (const [key, settled] of result.promoted) {
    void cardReceiptStore.save(key, settled);
  }
  for (const key of result.removed) {
    void cardReceiptStore.remove(key);
  }
}

export interface UseNativeConversationCardsInput {
  session: NativeSessionInfo | undefined;
  snapshot: ConversationSnapshot | undefined;
  events: readonly NativeSessionEvent[];
  historyTargetRef: MutableRefObject<NativeSessionTargetParams | undefined>;
  latestCommandsRef: MutableRefObject<readonly NativeCommandReceipt[]>;
  latestEventsRef: MutableRefObject<readonly NativeSessionEvent[]>;
  sendTextRef: MutableRefObject<(text: string) => Promise<NativeCardSendOutcome>>;
  alive: MutableRefObject<boolean>;
}

export function useNativeConversationCards(input: UseNativeConversationCardsInput) {
  const {
    session,
    snapshot,
    events,
    historyTargetRef,
    latestCommandsRef,
    latestEventsRef,
    sendTextRef,
    alive,
  } = input;
  const [cardReceipts, setCardReceipts] = useState<Record<string, InteractiveCardReceipt>>({});
  const cardReceiptsRef = useRef(cardReceipts);
  cardReceiptsRef.current = cardReceipts;

  const updateCardReceipts = useCallback(
    (
      updater: (
        current: Record<string, InteractiveCardReceipt>,
      ) => Record<string, InteractiveCardReceipt>,
    ) => {
      setCardReceipts((current) => {
        const next = updater(current);
        cardReceiptsRef.current = next;
        return next;
      });
    },
    [],
  );

  const cardSessionScope = `${session?.executionNodeId ?? ''}:${session?.id ?? ''}`;
  const cardSessionScopeRef = useRef(cardSessionScope);
  cardSessionScopeRef.current = cardSessionScope;

  useEffect(() => {
    let active = true;
    void cardReceiptStore.load().then((persisted) => {
      if (!active || !alive.current) return;
      if (Object.entries(persisted).length === 0) return;
      const merged = { ...persisted, ...cardReceiptsRef.current };
      const result = reconcileScopedQueuedReceipts(
        merged,
        cardSessionScopeRef.current,
        latestCommandsRef.current,
        latestEventsRef.current,
      );
      cardReceiptsRef.current = result.next;
      setCardReceipts(result.next);
      persistReconciliation(result);
    });
    return () => {
      active = false;
    };
  }, [alive, cardSessionScope, latestCommandsRef, latestEventsRef]);

  useEffect(() => {
    if (!snapshot) return;
    const result = reconcileScopedQueuedReceipts(
      cardReceiptsRef.current,
      cardSessionScope,
      snapshot.commands,
      events,
    );
    if (!result.changed) return;
    cardReceiptsRef.current = result.next;
    setCardReceipts(result.next);
    persistReconciliation(result);
  }, [snapshot, events, cardSessionScope]);

  const submitCard = useCallback(
    async (cardKey: string, replyText: string, summary: string): Promise<NativeCardSendOutcome> => {
      const originScope = cardSessionScopeRef.current;
      const outcome = await sendTextRef.current(replyText);
      const sameScope = alive.current && cardSessionScopeRef.current === originScope;
      if (outcome.status === 'submitted') {
        const nextReceipt: InteractiveCardReceipt = { phase: 'submitted', summary };
        void cardReceiptStore.save(cardKey, nextReceipt);
        if (sameScope) updateCardReceipts((current) => ({ ...current, [cardKey]: nextReceipt }));
        return sameScope ? outcome : { status: 'failed' };
      }
      if (outcome.status === 'queued') {
        const cachedData = historyTargetRef.current
          ? getResourceCache()?.conversations?.read(historyTargetRef.current)?.data
          : undefined;
        const queuedReceipt: InteractiveCardReceipt = {
          phase: 'queued',
          commandId: outcome.commandId,
          summary,
        };
        const reconciled = reconcileQueuedCardReceipt(
          queuedReceipt,
          cachedData?.commands ?? latestCommandsRef.current,
          cachedData?.events ?? latestEventsRef.current,
        );
        if (!reconciled) return { status: 'failed' };
        void cardReceiptStore.save(cardKey, reconciled);
        if (sameScope) updateCardReceipts((current) => ({ ...current, [cardKey]: reconciled }));
        if (!sameScope) return { status: 'failed' };
        return reconciled.phase === 'submitted' ? { status: 'submitted' } : outcome;
      }
      return outcome;
    },
    [alive, historyTargetRef, latestCommandsRef, latestEventsRef, sendTextRef, updateCardReceipts],
  );

  const dismissCard = useCallback(
    (cardKey: string) => {
      const dismissed: InteractiveCardReceipt = { phase: 'dismissed' };
      updateCardReceipts((current) => ({ ...current, [cardKey]: dismissed }));
      void cardReceiptStore.save(cardKey, dismissed);
    },
    [updateCardReceipts],
  );

  return { cardReceipts, submitCard, dismissCard };
}
