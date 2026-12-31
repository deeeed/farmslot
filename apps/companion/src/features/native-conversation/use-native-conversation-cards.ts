import {
  type MutableRefObject,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';

import {
  Events,
  type InteractiveCardReceipt,
  type NativeCommandReceipt,
  type NativeSessionCardReceiptsChangedPayload,
  type NativeSessionCardReceiptsResult,
  type NativeSessionEvent,
  reconcileQueuedCardReceipt,
} from '@farmslot/protocol';
import { CardReceiptSync } from '@farmslot/protocol/client-cache';
import { undeliveredReceipt } from '@farmslot/protocol/native-session-models/queued-followups';

import { getResourceCache } from '../../lib/resource-cache';

import {
  cardReceiptStore,
  type ConversationSharedRefs,
  type NativeCardSendOutcome,
} from './native-conversation-controller.types';
import {
  reconcileScopedQueuedReceipts,
  type ScopedReceiptReconciliation,
} from './native-conversation-controller-helpers';
import type { useNativeConversationStreaming } from './use-native-conversation-streaming';

const NOTHING_SYNCED: Readonly<Record<string, InteractiveCardReceipt>> = {};

/**
 * The gateway's settled receipts for the open session, read once per admitted conversation
 * subscription and again on its change event, and a way to keep and send the ones settled here.
 */
function useSyncedCardReceipts(input: UseNativeConversationCardsInput) {
  const { client, streaming } = input;
  const { session } = streaming;
  const { subscriptionId } = streaming.historyObservation;
  const [, changed] = useReducer((count: number) => count + 1, 0);
  // A run worker's conversation has no links record of its own to sync through.
  const sync = useMemo(() => {
    if (!client || input.worker) return undefined;
    return new CardReceiptSync({
      request: (method, params) => client.request(method, params),
      localReceipts: async () => Object.entries(await cardReceiptStore.load()),
      changed,
      failed: (error) => console.warn('[card-receipts] not synced with the gateway:', error),
    });
  }, [client, input.worker]);
  const sessionId = session?.id;
  const executionNodeId = session?.executionNodeId;
  useEffect(() => {
    if (!client || !sync || !sessionId || !executionNodeId || !subscriptionId) return;
    const stop = client.subscribe(Events.NATIVE_SESSION_CARD_RECEIPTS_CHANGED, (payload) =>
      sync.receive(payload as NativeSessionCardReceiptsChangedPayload),
    );
    sync.follow({ sessionId, executionNodeId }, subscriptionId);
    return stop;
  }, [client, sync, sessionId, executionNodeId, subscriptionId]);
  // Read from the instance: another gateway's client starts with nothing synced.
  const map = sync?.synced;
  const synced = useMemo(() => (map?.size ? Object.fromEntries(map) : NOTHING_SYNCED), [map]);
  // Bound to its client, so a reply that settles after a gateway switch reports to its own gateway.
  const keep = useCallback(
    (cardKey: string, receipt: InteractiveCardReceipt) => {
      void cardReceiptStore.save(cardKey, receipt);
      void sync?.push(cardKey, receipt);
    },
    [sync],
  );
  return { synced, keep };
}

/**
 * A receipt settled on any device wins over what this one still holds as open or queued. A queued
 * reply wins only over the receipt its card already had when it was answered again (`answeredOver`).
 */
function useSettledFirst(
  own: Record<string, InteractiveCardReceipt>,
  synced: Readonly<Record<string, InteractiveCardReceipt>>,
  answeredOver: RefObject<Map<string, string>>,
): Record<string, InteractiveCardReceipt> {
  return useMemo(() => {
    if (synced === NOTHING_SYNCED) return own;
    const shown = { ...own, ...synced };
    for (const [key, over] of answeredOver.current)
      if (own[key]?.phase === 'queued' && JSON.stringify(synced[key]) === over)
        shown[key] = own[key];
    return shown;
  }, [own, synced, answeredOver]);
}

type KeepReceipt = ReturnType<typeof useSyncedCardReceipts>['keep'];

function persistReconciliation(result: ScopedReceiptReconciliation, keep: KeepReceipt): void {
  for (const [key, settled] of result.promoted) {
    keep(key, settled);
  }
  for (const key of result.removed) {
    void cardReceiptStore.remove(key);
  }
}

/** What the hook needs of the gateway client. */
export interface CardReceiptClient {
  request(method: string, params: unknown): Promise<NativeSessionCardReceiptsResult>;
  subscribe(event: string, listener: (payload: unknown) => void): () => void;
}

type Streaming = ReturnType<typeof useNativeConversationStreaming>;

export interface UseNativeConversationCardsInput {
  client: CardReceiptClient | null | undefined;
  /** The conversation belongs to a run's worker. */
  worker: boolean;
  /** The gateway announces receipt changes to the admitted `historyObservation` stream. */
  streaming: Pick<
    Streaming,
    'session' | 'snapshot' | 'historyTargetRef' | 'latestCommandsRef' | 'latestEventsRef'
  > & {
    transcript: Pick<Streaming['transcript'], 'events'>;
    historyObservation: Pick<Streaming['historyObservation'], 'subscriptionId'>;
  };
  sendTextRef: MutableRefObject<(text: string) => Promise<NativeCardSendOutcome>>;
  alive: MutableRefObject<boolean>;
  reopenCardsRef: ConversationSharedRefs['reopenCardsRef'];
}

/** The receipts this device holds. Queued ones of the open session settle as the host reports them. */
function useOwnCardReceipts(input: UseNativeConversationCardsInput, keep: KeepReceipt) {
  const { streaming, alive } = input;
  const { session, snapshot, latestCommandsRef, latestEventsRef } = streaming;
  const { events } = streaming.transcript;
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

  /** Who waits to hear whether a queued command was delivered, by command ID. */
  const waiting = useRef(new Map<string, (delivered: boolean) => void>());
  const whenDelivered = useCallback(
    (commandId: string) =>
      new Promise<boolean>((resolve) => waiting.current.set(commandId, resolve)),
    [],
  );

  const cardSessionScope = `${session?.executionNodeId ?? ''}:${session?.id ?? ''}`;
  const cardSessionScopeRef = useRef(cardSessionScope);
  cardSessionScopeRef.current = cardSessionScope;

  /** Settles queued receipts of the open session, and keeps `source` as what this screen shows. */
  const settleQueued = useCallback(
    (
      source: Record<string, InteractiveCardReceipt>,
      commands: readonly NativeCommandReceipt[],
      events: readonly NativeSessionEvent[],
    ) => {
      const result = reconcileScopedQueuedReceipts(
        source,
        cardSessionScopeRef.current,
        commands,
        events,
      );
      if (result.next === cardReceiptsRef.current) return;
      cardReceiptsRef.current = result.next;
      setCardReceipts(result.next);
      persistReconciliation(result, keep);
      const answer = (key: string, delivered: boolean) => {
        const queued = source[key];
        if (queued?.phase !== 'queued') return;
        waiting.current.get(queued.commandId)?.(delivered);
        waiting.current.delete(queued.commandId);
      };
      for (const [key] of result.promoted) answer(key, true);
      for (const key of result.removed) answer(key, false);
    },
    [keep],
  );

  useEffect(() => {
    let active = true;
    void cardReceiptStore.load().then((persisted) => {
      if (!active || !alive.current) return;
      if (Object.entries(persisted).length === 0) return;
      const merged = { ...persisted, ...cardReceiptsRef.current };
      settleQueued(merged, latestCommandsRef.current, latestEventsRef.current);
    });
    return () => {
      active = false;
    };
  }, [alive, cardSessionScope, latestCommandsRef, latestEventsRef, settleQueued]);

  useEffect(() => {
    if (snapshot) settleQueued(cardReceiptsRef.current, snapshot.commands, events);
  }, [snapshot, events, cardSessionScope, settleQueued]);

  input.reopenCardsRef.current = (undelivered) =>
    settleQueued(
      cardReceiptsRef.current,
      undelivered.map(undeliveredReceipt),
      latestEventsRef.current,
    );

  return { cardReceipts, updateCardReceipts, cardSessionScopeRef, whenDelivered };
}

export function useNativeConversationCards(input: UseNativeConversationCardsInput) {
  const { streaming, sendTextRef, alive } = input;
  const { historyTargetRef, latestCommandsRef, latestEventsRef } = streaming;
  const { synced, keep } = useSyncedCardReceipts(input);
  const { cardReceipts, updateCardReceipts, cardSessionScopeRef, whenDelivered } =
    useOwnCardReceipts(input, keep);
  const syncedRef = useRef(synced);
  syncedRef.current = synced;
  const answeredOver = useRef(new Map<string, string>());

  const submitCard = useCallback(
    async (cardKey: string, replyText: string, summary: string): Promise<NativeCardSendOutcome> => {
      const originScope = cardSessionScopeRef.current;
      const answered = syncedRef.current[cardKey];
      const outcome = await sendTextRef.current(replyText);
      const sameScope = alive.current && cardSessionScopeRef.current === originScope;
      if (outcome.status === 'submitted') {
        const nextReceipt: InteractiveCardReceipt = { phase: 'submitted', summary };
        keep(cardKey, nextReceipt);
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
        keep(cardKey, reconciled);
        if (answered) answeredOver.current.set(cardKey, JSON.stringify(answered));
        if (sameScope) updateCardReceipts((current) => ({ ...current, [cardKey]: reconciled }));
        if (!sameScope) return { status: 'failed' };
        if (reconciled.phase === 'submitted') return { status: 'submitted' };
        return { ...outcome, delivered: whenDelivered(outcome.commandId) };
      }
      return outcome;
    },
    [
      alive,
      cardSessionScopeRef,
      historyTargetRef,
      latestCommandsRef,
      latestEventsRef,
      sendTextRef,
      keep,
      updateCardReceipts,
      whenDelivered,
    ],
  );

  const dismissCard = useCallback(
    (cardKey: string) => {
      const dismissed: InteractiveCardReceipt = { phase: 'dismissed' };
      updateCardReceipts((current) => ({ ...current, [cardKey]: dismissed }));
      keep(cardKey, dismissed);
    },
    [keep, updateCardReceipts],
  );

  return {
    cardReceipts: useSettledFirst(cardReceipts, synced, answeredOver),
    submitCard,
    dismissCard,
  };
}
