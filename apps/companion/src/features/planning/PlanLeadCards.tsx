import { useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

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
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { useResourceQuery } from '../../hooks/useResourceQuery';
import { colors, fonts, radii, spacing } from '../../lib/theme';
import { useConnectionStore } from '../../store/connection';
import {
  type CompanionCardSubmitOutcome,
  NativeInteractiveCard,
} from '../native-conversation/components/NativeInteractiveCard';
import { openCompanionCardTarget } from '../native-conversation/open-companion-card-target';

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

const GraphCardListObserver = React.memo(function GraphCardListObserver({
  graphId,
  active,
  onUpdate,
}: {
  graphId: string;
  active: boolean;
  onUpdate: (graphId: string, cards: readonly WorkGraphCard[] | undefined) => void;
}) {
  const query = useMemo(
    () =>
      active ? resourceQuery<WorkGraphGetResult>(Methods.WORK_GRAPH_GET, { graphId }) : undefined,
    [active, graphId],
  );
  const observation = useResourceQuery(query);
  const cards = observation.data?.graph.cards;
  useEffect(() => {
    if (!active) return;
    if (observation.data !== undefined) {
      onUpdate(graphId, cards ?? []);
    }
  }, [active, cards, graphId, observation.data, onUpdate]);
  useEffect(() => () => onUpdate(graphId, undefined), [graphId, onUpdate]);
  return null;
});

interface PlanLeadCardItemProps {
  entry: PinnedPlanCardEntry;
  busy: boolean;
  connected: boolean;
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
  connected,
  resetNonce,
  gatewayUrl,
  artifactAuthHeaders,
  onSubmitReply,
  onTransition,
  onNavigate,
}: PlanLeadCardItemProps) {
  const cardInstanceKey = `${entry.graphId}:${entry.card.id}:${entry.card.revision}:${entry.card.receiptStatus}:${entry.card.pendingCommand?.commandId ?? ''}:${resetNonce}`;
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
            disabled={busy || !connected}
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
        disabled={busy || !connected}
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
  connected: boolean;
  copilotSession: CopilotStatusResult['session'] | undefined;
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
      const client = useConnectionStore.getState().client;
      const cardKey = `${entry.graphId}:${entry.card.id}`;
      if (!client || !params.connected) {
        if (receiptStatus === 'dismissed') bumpDismissReset(cardKey);
        setError('Connect to the gateway before updating a Plan card.');
        return;
      }
      setBusyCardKey(cardKey);
      setError(null);
      setNotice(null);
      try {
        await client.request(Methods.WORK_GRAPH_CARD_TRANSITION, {
          graphId: entry.graphId,
          cardId: entry.card.id,
          expectedRevision: entry.card.revision,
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
    [bumpDismissReset, params.connected],
  );

  const submitReply = useCallback(
    async (
      entry: PinnedPlanCardEntry,
      replyText: string,
      summary: string,
    ): Promise<CompanionCardSubmitOutcome> => {
      setError(null);
      setNotice(null);
      const client = useConnectionStore.getState().client;
      if (!client || !params.connected) {
        setError('Connect to the gateway before sending a response.');
        return { status: 'failed' };
      }
      const graph = params.graphs.find((item) => item.graph.id === entry.graphId);
      const target = resolvePlanCardLeadTarget({
        copilot: params.copilotSession,
        authorSessionId: entry.card.authorSessionId,
        graphNodes: graph?.nodes,
      });
      if (!target) {
        setError('Start Co-Pilot Lead before sending a response from Plan.');
        return { status: 'failed' };
      }
      const cardKey = `${entry.graphId}:${entry.card.id}`;
      setBusyCardKey(cardKey);
      try {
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
      } finally {
        setBusyCardKey((current) => (current === cardKey ? null : current));
      }
    },
    [params.connected, params.copilotSession, params.graphs],
  );

  return { busyCardKey, dismissResetCounts, notice, error, transitionCard, submitReply };
}

function useHydratedPlanCardGraphs(graphs: readonly WorkGraphProjection[]) {
  const [cardsByGraph, setCardsByGraph] = useState<Record<string, readonly WorkGraphCard[]>>({});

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
    (graphId: string, cards: readonly WorkGraphCard[] | undefined) => {
      setCardsByGraph((current) => {
        if (!cards) {
          if (!(graphId in current)) return current;
          const next = { ...current };
          delete next[graphId];
          return next;
        }
        if (current[graphId] === cards) return current;
        return { ...current, [graphId]: cards };
      });
    },
    [],
  );

  const hydratedGraphs = useMemo(
    () =>
      graphs.map((item) => {
        if (item.cards?.length) return item;
        const loaded = cardsByGraph[item.graph.id];
        return loaded?.length ? { ...item, cards: [...loaded] } : item;
      }),
    [cardsByGraph, graphs],
  );

  return { observedGraphIds, hydratedGraphs, handleGraphCards };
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
  const { observedGraphIds, hydratedGraphs, handleGraphCards } = useHydratedPlanCardGraphs(graphs);

  const entries = useMemo(
    () => collectPinnedPlanCards(hydratedGraphs, focusedGraphId ?? undefined),
    [focusedGraphId, hydratedGraphs],
  );
  const copilotQuery = useResourceQuery(
    active && entries.length > 0 ? copilotStatusQuery : undefined,
  );
  const { busyCardKey, dismissResetCounts, notice, error, transitionCard, submitReply } =
    usePlanLeadCardActions({
      graphs: hydratedGraphs,
      connected,
      copilotSession: copilotQuery.data?.session,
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
      onUpdate={handleGraphCards}
    />
  ));

  if (entries.length === 0) {
    return observers.length > 0 ? <>{observers}</> : null;
  }

  const renderEntry = (entry: PinnedPlanCardEntry) => {
    const cardKey = `${entry.graphId}:${entry.card.id}`;
    return (
      <PlanLeadCardItem
        key={cardKey}
        entry={entry}
        busy={busyCardKey === cardKey}
        connected={connected}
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

const styles = StyleSheet.create({
  container: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.sm,
    padding: spacing.md,
  },
  headerRow: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    gap: spacing.xs,
  },
  titleRow: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  title: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  pill: {
    backgroundColor: colors.accent + '26',
    borderColor: colors.accent + '55',
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
  },
  pillText: {
    color: colors.accent,
    fontSize: 11,
    fontWeight: '700',
  },
  mutedPill: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
  },
  mutedPillText: {
    color: colors.textMuted,
    fontSize: 11,
    fontWeight: '600',
  },
  toggleBtn: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
  },
  toggleBtnText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  cardItem: {
    gap: spacing.xs,
  },
  metaRow: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  metaText: {
    color: colors.textMuted,
    flex: 1,
    fontFamily: fonts.mono,
    fontSize: 11,
  },
  notice: {
    color: colors.statusOk,
    fontSize: fonts.sizeXs,
    fontWeight: '600',
  },
  error: {
    color: colors.statusFail,
    fontSize: fonts.sizeXs,
    fontWeight: '600',
  },
});
