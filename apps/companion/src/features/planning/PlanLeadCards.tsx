import { useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  collectPinnedPlanCards,
  type CopilotStatusResult,
  executePlanCardReply,
  type InteractiveCardTarget,
  Methods,
  type NativeSessionSendResult,
  type PinnedPlanCardEntry,
  resolvePlanCardLeadTarget,
  type WorkGraphCard,
  type WorkGraphCardReceiptStatus,
  workGraphCardReceiptToInteractiveReceipt,
  type WorkGraphGetResult,
  type WorkGraphProjection,
} from '@farmslot/protocol';
import { canActOn, type ResourceQuery, resourceQuery } from '@farmslot/protocol/client-cache';

import { useResourceQuery } from '../../hooks/useResourceQuery';
import { useConnectionStore } from '../../store/connection';
import {
  type CompanionCardSubmitOutcome,
  NativeInteractiveCard,
} from '../native-conversation/components/NativeInteractiveCard';
import { openCompanionCardTarget } from '../native-conversation/open-companion-card-target';

import { planLeadCardStyles as styles } from './plan-lead-cards-styles';
import { currentPlanningRead } from './planning-resources';

const copilotStatusQuery = resourceQuery<CopilotStatusResult>(Methods.COPILOT_STATUS, {});

function createPlanReplyCommandId(): string {
  return `mobile-plan-card-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface PlanLeadCardsProps {
  graphs: readonly WorkGraphProjection[];
  focusedGraphId?: string | null;
  connected: boolean;
  active: boolean;
}

interface GraphCardReadSnapshot {
  query: ResourceQuery<WorkGraphGetResult>;
  data: WorkGraphGetResult;
  cards: readonly WorkGraphCard[];
  actable: boolean;
}

const GraphCardListObserver = React.memo(function GraphCardListObserver({
  graphId,
  active,
  connected,
  onUpdate,
}: {
  graphId: string;
  active: boolean;
  connected: boolean;
  onUpdate: (graphId: string, snapshot: GraphCardReadSnapshot | undefined) => void;
}) {
  const detailQuery = useMemo(
    () => resourceQuery<WorkGraphGetResult>(Methods.WORK_GRAPH_GET, { graphId }),
    [graphId],
  );
  const observation = useResourceQuery(active ? detailQuery : undefined);
  useEffect(() => {
    if (!active) return;
    if (observation.data !== undefined) {
      onUpdate(graphId, {
        query: detailQuery,
        data: observation.data,
        cards: observation.data.graph.cards ?? [],
        actable: canActOn(observation, connected),
      });
    }
  }, [active, connected, detailQuery, graphId, observation, onUpdate]);
  useEffect(() => () => onUpdate(graphId, undefined), [graphId, onUpdate]);
  return null;
});

interface PlanLeadCardItemProps {
  entry: PinnedPlanCardEntry;
  busy: boolean;
  actable: boolean;
  resetNonce: number;
  gatewayUrl?: string;
  artifactAuthHeaders: ReturnType<
    typeof useConnectionStore.getState
  >['activeProfileHttpAuthHeaders'];
  onSubmitReply: (
    entry: PinnedPlanCardEntry,
    replyText: string,
    summary: string,
  ) => Promise<CompanionCardSubmitOutcome>;
  onTransition: (entry: PinnedPlanCardEntry, status: WorkGraphCardReceiptStatus) => void;
  onNavigate: (target: InteractiveCardTarget) => void;
}

const PlanLeadCardItem = React.memo(function PlanLeadCardItem({
  entry,
  busy,
  actable,
  resetNonce,
  gatewayUrl,
  artifactAuthHeaders,
  onSubmitReply,
  onTransition,
  onNavigate,
}: PlanLeadCardItemProps) {
  // Keep identity stable across pendingCommand claims so drafts survive rejected sends.
  const cardInstanceKey = `${entry.graphId}:${entry.card.id}:${entry.card.incarnation ?? ''}:${entry.card.revision}:${entry.card.receiptStatus}:${resetNonce}`;
  const isResolved = entry.card.receiptStatus !== 'open';
  return (
    <View style={styles.cardItem} testID={`companion-plan-lead-card-${entry.card.id}`}>
      <View style={styles.metaRow}>
        <Text style={styles.metaText} numberOfLines={1}>
          {entry.graphTitle} · {entry.graphProject} · {entry.card.id}
        </Text>
        {isResolved ? (
          <Pressable
            style={styles.toggleBtn}
            disabled={busy || !actable}
            testID={`companion-plan-lead-card-reopen-${entry.card.id}`}
            onPress={() => onTransition(entry, 'open')}
          >
            <Text style={styles.toggleBtnText}>Reopen</Text>
          </Pressable>
        ) : null}
      </View>
      <NativeInteractiveCard
        card={entry.card.card}
        cardKey={cardInstanceKey}
        disabled={busy || !actable}
        receipt={workGraphCardReceiptToInteractiveReceipt(entry.card)}
        discoverModels={false}
        gatewayUrl={gatewayUrl}
        artifactAuthHeaders={artifactAuthHeaders}
        onSubmitReply={(replyText, summary) => onSubmitReply(entry, replyText, summary)}
        onDismiss={() => onTransition(entry, 'dismissed')}
        onNavigate={onNavigate}
      />
    </View>
  );
});

function usePlanLeadCardActions(params: {
  graphs: readonly WorkGraphProjection[];
  snapshotsByGraph: Readonly<Record<string, GraphCardReadSnapshot>>;
  connected: boolean;
  copilotData: CopilotStatusResult | undefined;
}) {
  const [busyCardKey, setBusyCardKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dismissResetCounts, setDismissResetCounts] = useState<Record<string, number>>({});

  const bumpDismissReset = useCallback((cardKey: string) => {
    setDismissResetCounts((current) => ({ ...current, [cardKey]: (current[cardKey] ?? 0) + 1 }));
  }, []);

  const transitionCard = useCallback(
    async (entry: PinnedPlanCardEntry, receiptStatus: WorkGraphCardReceiptStatus) => {
      const cardKey = `${entry.graphId}:${entry.card.id}`;
      setBusyCardKey(cardKey);
      setError(null);
      setNotice(null);
      try {
        const snap = params.snapshotsByGraph[entry.graphId];
        const client = snap
          ? currentPlanningRead(snap.query, snap.data).client
          : useConnectionStore.getState().client;
        if (!client || !params.connected) {
          throw new Error('Wait for current planning data before updating a Plan card.');
        }
        await client.request(Methods.WORK_GRAPH_CARD_TRANSITION, {
          graphId: entry.graphId,
          cardId: entry.card.id,
          expectedRevision: entry.card.revision,
          ...(entry.card.incarnation ? { expectedIncarnation: entry.card.incarnation } : {}),
          receiptStatus,
          ...(receiptStatus === 'open' ? { pendingCommand: null } : {}),
        });
      } catch (err) {
        if (receiptStatus === 'dismissed') bumpDismissReset(cardKey);
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyCardKey((current) => (current === cardKey ? null : current));
      }
    },
    [bumpDismissReset, params.connected, params.snapshotsByGraph],
  );

  const submitReply = useCallback(
    async (
      entry: PinnedPlanCardEntry,
      replyText: string,
      summary: string,
    ): Promise<CompanionCardSubmitOutcome> => {
      setError(null);
      setNotice(null);
      const cardKey = `${entry.graphId}:${entry.card.id}`;
      setBusyCardKey(cardKey);
      try {
        const snap = params.snapshotsByGraph[entry.graphId];
        const graphRead = snap ? currentPlanningRead(snap.query, snap.data) : undefined;
        const copilotRead = currentPlanningRead(copilotStatusQuery, params.copilotData);
        const client = graphRead?.client ?? copilotRead.client;
        const graph =
          graphRead?.data.graph ?? params.graphs.find((item) => item.graph.id === entry.graphId);
        const target = resolvePlanCardLeadTarget({
          copilot: copilotRead.data.session,
          authorSessionId: entry.card.authorSessionId,
          graphNodes: graph?.nodes,
        });
        if (!target) {
          setError('Start Co-Pilot Lead before sending a response from Plan.');
          return { status: 'failed' };
        }
        const outcome = await executePlanCardReply({
          entry,
          target,
          commandId: createPlanReplyCommandId(),
          replyText,
          summary,
          transition: (input) => client.request(Methods.WORK_GRAPH_CARD_TRANSITION, input),
          send: (input) =>
            client.request<NativeSessionSendResult>(Methods.NATIVE_SESSION_SEND, input),
        });
        if ('error' in outcome && outcome.error) setError(outcome.error);
        if ('notice' in outcome && outcome.notice) setNotice(outcome.notice);
        return outcome.status === 'queued'
          ? { status: 'queued', commandId: outcome.commandId }
          : { status: outcome.status };
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return { status: 'failed' };
      } finally {
        setBusyCardKey((current) => (current === cardKey ? null : current));
      }
    },
    [params.copilotData, params.graphs, params.snapshotsByGraph],
  );

  return { busyCardKey, dismissResetCounts, notice, error, transitionCard, submitReply };
}

function useHydratedPlanCardGraphs(graphs: readonly WorkGraphProjection[]) {
  const [snapshotsByGraph, setSnapshotsByGraph] = useState<Record<string, GraphCardReadSnapshot>>(
    {},
  );

  const observedGraphIds = useMemo(
    () =>
      graphs
        .filter(
          (item) =>
            item.graph.status !== 'archived' && (item.cardCount ?? 0) > 0 && !item.cards?.length,
        )
        .map((item) => item.graph.id),
    [graphs],
  );

  const handleGraphCards = useCallback(
    (graphId: string, snapshot: GraphCardReadSnapshot | undefined) => {
      setSnapshotsByGraph((current) => {
        if (!snapshot) {
          if (!(graphId in current)) return current;
          const next = { ...current };
          delete next[graphId];
          return next;
        }
        const prev = current[graphId];
        if (prev && prev.data === snapshot.data && prev.actable === snapshot.actable) {
          return current;
        }
        return { ...current, [graphId]: snapshot };
      });
    },
    [],
  );

  const hydratedGraphs = useMemo(
    () =>
      graphs.map((item) => {
        if (item.cards?.length) return item;
        const loaded = snapshotsByGraph[item.graph.id]?.cards;
        return loaded?.length ? { ...item, cards: [...loaded] } : item;
      }),
    [graphs, snapshotsByGraph],
  );

  return { observedGraphIds, hydratedGraphs, snapshotsByGraph, handleGraphCards };
}

export const PlanLeadCards = React.memo(function PlanLeadCards({
  graphs,
  focusedGraphId,
  connected,
  active,
}: PlanLeadCardsProps) {
  const router = useRouter();
  const gatewayUrl = useConnectionStore((state) => state.gatewayUrl);
  const artifactAuthHeaders = useConnectionStore((state) => state.activeProfileHttpAuthHeaders);
  const [showResolved, setShowResolved] = useState(false);
  const { observedGraphIds, hydratedGraphs, snapshotsByGraph, handleGraphCards } =
    useHydratedPlanCardGraphs(graphs);

  const entries = useMemo(
    () => collectPinnedPlanCards(hydratedGraphs, focusedGraphId ?? undefined),
    [focusedGraphId, hydratedGraphs],
  );
  const copilotQuery = useResourceQuery(
    active && entries.length > 0 ? copilotStatusQuery : undefined,
  );
  const copilotActable = canActOn(copilotQuery, connected);
  const { busyCardKey, dismissResetCounts, notice, error, transitionCard, submitReply } =
    usePlanLeadCardActions({
      graphs: hydratedGraphs,
      snapshotsByGraph,
      connected,
      copilotData: copilotQuery.data,
    });

  const openEntries = useMemo(
    () => entries.filter((entry) => entry.card.receiptStatus === 'open'),
    [entries],
  );
  const resolvedEntries = useMemo(
    () => entries.filter((entry) => entry.card.receiptStatus !== 'open'),
    [entries],
  );

  const handleNavigate = useCallback(
    (target: InteractiveCardTarget) => openCompanionCardTarget(router, target),
    [router],
  );
  const handleTransition = useCallback(
    (entry: PinnedPlanCardEntry, status: WorkGraphCardReceiptStatus) => {
      void transitionCard(entry, status);
    },
    [transitionCard],
  );

  const observers = observedGraphIds.map((graphId) => (
    <GraphCardListObserver
      key={graphId}
      graphId={graphId}
      active={active}
      connected={connected}
      onUpdate={handleGraphCards}
    />
  ));

  if (entries.length === 0) {
    return observers.length > 0 ? <>{observers}</> : null;
  }

  const renderEntry = (entry: PinnedPlanCardEntry) => {
    const cardKey = `${entry.graphId}:${entry.card.id}`;
    const snap = snapshotsByGraph[entry.graphId];
    const cardActable = connected && copilotActable && (snap ? snap.actable : true);
    return (
      <PlanLeadCardItem
        key={cardKey}
        entry={entry}
        busy={busyCardKey === cardKey}
        actable={cardActable}
        resetNonce={dismissResetCounts[cardKey] ?? 0}
        gatewayUrl={gatewayUrl ?? undefined}
        artifactAuthHeaders={artifactAuthHeaders}
        onSubmitReply={submitReply}
        onTransition={handleTransition}
        onNavigate={handleNavigate}
      />
    );
  };

  return (
    <View style={styles.container} testID="companion-plan-lead-cards">
      {observers}
      <View style={styles.headerRow}>
        <View style={styles.titleRow}>
          <Text style={styles.title}>Co-Pilot Lead Cards</Text>
          <View style={styles.pill}>
            <Text style={styles.pillText}>{openEntries.length} open</Text>
          </View>
          {resolvedEntries.length > 0 ? (
            <View style={styles.mutedPill}>
              <Text style={styles.mutedPillText}>{resolvedEntries.length} past/dismissed</Text>
            </View>
          ) : null}
        </View>
        {resolvedEntries.length > 0 ? (
          <Pressable
            style={styles.toggleBtn}
            testID="companion-plan-lead-cards-toggle-resolved"
            onPress={() => setShowResolved((current) => !current)}
          >
            <Text style={styles.toggleBtnText}>
              {showResolved ? 'Hide resolved' : `Show (${resolvedEntries.length})`}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {notice ? <Text style={styles.notice}>{notice}</Text> : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}

      {openEntries.map(renderEntry)}
      {showResolved ? resolvedEntries.map(renderEntry) : null}
    </View>
  );
});
