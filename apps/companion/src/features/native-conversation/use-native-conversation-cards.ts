import { type MutableRefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  Events,
  type InteractiveCardReceipt,
  type NativeCommandReceipt,
  type NativeSessionCardReceiptsChangedPayload,
  type NativeSessionCardReceiptsResult,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionTargetParams,
  reconcileQueuedCardReceipt,
} from '@farmslot/protocol';
import { CardReceiptSync } from '@farmslot/protocol/client-cache';

import { getResourceCache } from '../../lib/resource-cache';

import {
  cardReceiptStore,
  type ConversationSnapshot,
  type GatewayClient,
  type NativeCardSendOutcome,
} from './native-conversation-controller.types';
import {
  reconcileScopedQueuedReceipts,
  type ScopedReceiptReconciliation,
} from './native-conversation-controller-helpers';

const NOTHING_SYNCED: Readonly<Record<string, InteractiveCardReceipt>> = {};

/**
 * The gateway's settled receipts for the open session, read once per admitted conversation
 * subscription and again on its change event, and a way to send the ones settled here.
 */
function useSyncedCardReceipts(input: UseNativeConversationCardsInput) {
  const { client, session, subscriptionId } = input;
  const [synced, setSynced] = useState(NOTHING_SYNCED);
  // A run worker's conversation has no links record of its own to sync through.
  const sync = useMemo(() => {
    if (!client || input.worker) return undefined;
    const created: CardReceiptSync = new CardReceiptSync({
      request: (method, params) => client.request<NativeSessionCardReceiptsResult>(method, params),
      localReceipts: async () => Object.entries(await cardReceiptStore.load()),
      changed: () => setSynced(Object.fromEntries(created.synced)),
      failed: (error) => console.warn('[card-receipts] not synced with the gateway:', error),
    });
    return created;
  }, [client, input.worker]);
  const sessionId = session?.id;
  const executionNodeId = session?.executionNodeId;
  useEffect(() => {
    if (!client || !sync || !sessionId || !executionNodeId || !subscriptionId) return;
    const stop = client.subscribe(Events.NATIVE_SESSION_CARD_RECEIPTS_CHANGED, (payload) =>
      sync.receive(payload as NativeSessionCardReceiptsChangedPayload),
    );
    void sync.sync({ sessionId, executionNodeId });
    return stop;
  }, [client, sync, sessionId, executionNodeId, subscriptionId]);
  const syncRef = useRef(sync);
  syncRef.current = sync;
  const share = useCallback((cardKey: string, receipt: InteractiveCardReceipt) => {
    void syncRef.current?.push(cardKey, receipt);
  }, []);
  return { synced, share };
}

type ShareReceipt = ReturnType<typeof useSyncedCardReceipts>['share'];

function persistReconciliation(result: ScopedReceiptReconciliation, share: ShareReceipt): void {
  for (const [key, settled] of result.promoted) {
    void cardReceiptStore.save(key, settled);
    share(key, settled);
  }
  for (const key of result.removed) {
    void cardReceiptStore.remove(key);
  }
}

export interface UseNativeConversationCardsInput {
  client: GatewayClient;
  /** The conversation belongs to a run's worker. */
  worker: boolean;
  /** The admitted conversation stream; the gateway announces receipt changes to it. */
  subscriptionId: string | undefined;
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
  const { synced, share } = useSyncedCardReceipts(input);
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
      persistReconciliation(result, share);
    });
    return () => {
      active = false;
    };
  }, [alive, cardSessionScope, latestCommandsRef, latestEventsRef, share]);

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
    persistReconciliation(result, share);
  }, [snapshot, events, cardSessionScope, share]);

  const submitCard = useCallback(
    async (cardKey: string, replyText: string, summary: string): Promise<NativeCardSendOutcome> => {
      const originScope = cardSessionScopeRef.current;
      const outcome = await sendTextRef.current(replyText);
      const sameScope = alive.current && cardSessionScopeRef.current === originScope;
      if (outcome.status === 'submitted') {
        const nextReceipt: InteractiveCardReceipt = { phase: 'submitted', summary };
        void cardReceiptStore.save(cardKey, nextReceipt);
        share(cardKey, nextReceipt);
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
        share(cardKey, reconciled);
        if (sameScope) updateCardReceipts((current) => ({ ...current, [cardKey]: reconciled }));
        if (!sameScope) return { status: 'failed' };
        return reconciled.phase === 'submitted' ? { status: 'submitted' } : outcome;
      }
      return outcome;
    },
    [
      alive,
      historyTargetRef,
      latestCommandsRef,
      latestEventsRef,
      sendTextRef,
      share,
      updateCardReceipts,
    ],
  );

  const dismissCard = useCallback(
    (cardKey: string) => {
      const dismissed: InteractiveCardReceipt = { phase: 'dismissed' };
      updateCardReceipts((current) => ({ ...current, [cardKey]: dismissed }));
      void cardReceiptStore.save(cardKey, dismissed);
      share(cardKey, dismissed);
    },
    [share, updateCardReceipts],
  );

  // A receipt settled on any device wins over what this one still holds as open or queued.
  const effective = useMemo(
    () => (synced === NOTHING_SYNCED ? cardReceipts : { ...cardReceipts, ...synced }),
    [cardReceipts, synced],
  );
  return { cardReceipts: effective, submitCard, dismissCard };
}
