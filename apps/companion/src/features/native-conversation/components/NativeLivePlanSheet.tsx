// MANUAL-000245 Live Plan sheet, loaded on first open so the conversation header stays light.
import { useRouter } from 'expo-router';
import { Fragment, useContext, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  buildLivePlanSections,
  type LivePlanChatCard,
  livePlanGraphForSession,
  type LivePlanRow,
  type LivePlanSession,
  livePlanSessionTree,
  livePlanStartOfDay,
  type LivePlanTarget,
  Methods,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type PRWatchListResult,
  withLivePlanChatCards,
  type WorkGraphCardListResult,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { BOTTOM_SHEET_DEFAULT_DETENTS } from '../../../components/bottom-sheet-model';
import {
  BottomSheet,
  BottomSheetHeader,
  BottomSheetScrollView,
} from '../../../components/BottomSheet';
import { useResourceQuery } from '../../../hooks/useResourceQuery';
import { useSharedClock } from '../../../hooks/useSharedClock';
import { getResourceNativeOwnerId } from '../../../lib/resource-cache';
import { createStandaloneNativeListQuery } from '../../../lib/sessions-screen';
import { colors, fonts, radii, spacing } from '../../../lib/theme';
import { useWorkspaceRenderAccess } from '../../../lib/use-workspace-render-access';
import { useRunStore } from '../../../store/runs';
import { openLivePlanTarget } from '../../planning/live-plan-navigation';
import { backlogPlanningQuery, workGraphsPlanningQuery } from '../../planning/planning-resources';
import { nativeStyles } from '../styles/native-conversation.styles';

import { LivePlanCardsContext } from './live-plan-cards-context';

const prMonitorsQuery = resourceQuery<PRWatchListResult>(Methods.PR_WATCH_LIST);

const TONE_COLOR: Readonly<Record<LivePlanRow['tone'], string>> = {
  attention: colors.statusWarn,
  // The base accent is too dark for small text on a card.
  active: colors.accentHover,
  muted: colors.textMuted,
  success: colors.statusOk,
};

interface PlanRowActions {
  onOpen: (target: LivePlanTarget) => void;
  onOpenCard: (cardKey: string) => void;
}

function PlanRow({ row, actions }: { row: LivePlanRow; actions: PlanRowActions }) {
  const { target, cardKey } = row;
  const press = cardKey
    ? () => actions.onOpenCard(cardKey)
    : target
      ? () => actions.onOpen(target)
      : undefined;
  return (
    <View style={styles.row}>
      <Pressable
        testID={`companion-live-plan-row-${row.key}`}
        accessibilityRole={cardKey ? 'button' : target ? 'link' : undefined}
        disabled={!press}
        style={styles.rowMain}
        onPress={press}
      >
        <View style={[styles.dot, { backgroundColor: TONE_COLOR[row.tone] }]} />
        <View style={styles.rowBody}>
          <Text style={styles.rowLabel} numberOfLines={1}>
            {row.label}
          </Text>
          {row.detail ? (
            <Text style={styles.rowDetail} numberOfLines={3}>
              {row.detail}
            </Text>
          ) : null}
        </View>
        {row.badge ? (
          <Text style={[styles.badge, { color: TONE_COLOR[row.tone] }]}>{row.badge}</Text>
        ) : null}
      </Pressable>
      {row.links?.length ? (
        <View style={styles.jumps}>
          {row.links.map((link) => (
            <Pressable
              key={link.label}
              testID={`companion-live-plan-jump-${row.key}-${link.label}`}
              accessibilityRole="link"
              accessibilityLabel={`Open ${link.label} for ${row.label}`}
              hitSlop={6}
              style={styles.jump}
              onPress={() => actions.onOpen(link.target)}
            >
              <Text style={styles.jumpText}>{link.label}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}

function Section({
  id,
  title,
  rows,
  hidden,
  empty,
  actions,
}: {
  id: string;
  title: string;
  rows: readonly LivePlanRow[];
  hidden: number;
  empty: string;
  actions: PlanRowActions;
}) {
  return (
    <View style={styles.section} testID={`companion-live-plan-${id}`}>
      <Text style={styles.sectionTitle}>
        {title} ({rows.length + hidden})
      </Text>
      {rows.map((row, index) => (
        <Fragment key={row.key}>
          {row.group && row.group !== rows[index - 1]?.group ? (
            <Text style={styles.group} numberOfLines={1}>
              {row.group}
            </Text>
          ) : null}
          <PlanRow row={row} actions={actions} />
        </Fragment>
      ))}
      {rows.length ? null : <Text style={styles.empty}>{empty}</Text>}
      {hidden ? <Text style={styles.empty}>{hidden} more not shown</Text> : null}
    </View>
  );
}

function earliestPendingRequestAt(
  pendingRequests: readonly NativeSessionEvent[],
): string | undefined {
  let first: string | undefined;
  for (const event of pendingRequests) {
    if (!event.request || event.responseState || !event.at) continue;
    if (!first || event.at < first) first = event.at;
  }
  return first;
}

/** Live sections for the open session: its graph, ADR-079 child sessions and their runs. */
function useLivePlanSections(
  session: NativeSessionInfo,
  context: {
    cards: readonly LivePlanChatCard[];
    pendingRequests?: readonly NativeSessionEvent[];
    pendingRequestsOmitted?: number;
  },
) {
  const { cards: chatCards, pendingRequests, pendingRequestsOmitted } = context;
  const access = useWorkspaceRenderAccess();
  const farm = access === 'farm';
  const graphs = useResourceQuery(farm ? workGraphsPlanningQuery : undefined).data?.graphs;
  const inventoryQuery = useMemo(
    () => createStandaloneNativeListQuery(getResourceNativeOwnerId()),
    [],
  );
  const inventory = useResourceQuery(inventoryQuery).data?.sessions;
  const monitors = useResourceQuery(farm ? prMonitorsQuery : undefined).data?.monitors;
  const backlog = useResourceQuery(farm ? backlogPlanningQuery : undefined).data?.items;
  const runs = useRunStore((state) => state.runs);
  const graph = useMemo(() => livePlanGraphForSession(graphs, session.id), [graphs, session.id]);
  // The list row only counts pinned cards; read them when there are any.
  const cardsGraphId = graph?.cardCount ? graph.graph.id : undefined;
  const cardsQuery = useMemo(
    () =>
      cardsGraphId
        ? resourceQuery<WorkGraphCardListResult>(Methods.WORK_GRAPH_CARD_LIST, {
            graphId: cardsGraphId,
          })
        : undefined,
    [cardsGraphId],
  );
  const graphCards = useResourceQuery(cardsQuery).data?.cards;
  const nowMs = useSharedClock(60_000, true);
  const sections = useMemo(() => {
    const listed = inventory?.find(
      (item) => item.id === session.id && item.executionNodeId === session.executionNodeId,
    );
    const pendingRequestSince =
      pendingRequests !== undefined
        ? (earliestPendingRequestAt(pendingRequests) ??
          ((pendingRequestsOmitted ?? 0) > 0
            ? (session.pendingRequestSince ??
              listed?.pendingRequestSince ??
              new Date().toISOString())
            : undefined))
        : (session.pendingRequestSince ?? listed?.pendingRequestSince);
    const rootSession: LivePlanSession = {
      ...listed,
      ...session,
      ...(pendingRequestSince ? { pendingRequestSince } : { pendingRequestSince: undefined }),
    };
    const known: LivePlanSession[] = [
      rootSession,
      ...(inventory ?? []).filter(
        (item) => !(item.id === session.id && item.executionNodeId === session.executionNodeId),
      ),
    ];
    return buildLivePlanSections({
      graph,
      sessions: livePlanSessionTree(known, session.id),
      runs,
      monitors,
      backlog,
      graphCards,
      startOfDayMs: livePlanStartOfDay(nowMs),
      nowMs,
    });
  }, [
    graph,
    inventory,
    pendingRequests,
    pendingRequestsOmitted,
    runs,
    session,
    monitors,
    backlog,
    graphCards,
    nowMs,
  ]);
  const withCards = useMemo(
    () => withLivePlanChatCards(sections, chatCards),
    [sections, chatCards],
  );
  return { farm, graph, sections: withCards };
}

export function NativeLivePlanSheet({
  session,
  onClose,
}: {
  session: NativeSessionInfo;
  onClose: () => void;
}) {
  const router = useRouter();
  const planContext = useContext(LivePlanCardsContext);
  const { cards, onSelect } = planContext;
  const { farm, graph, sections } = useLivePlanSections(session, planContext);
  const [showShipped, setShowShipped] = useState(false);
  const [error, setError] = useState('');
  const open = (target: LivePlanTarget) => {
    // A PR opens outside the app; keep the sheet so a failed hand-off can be shown here.
    if (target.kind !== 'pr') onClose();
    openLivePlanTarget(router, target, (cause) =>
      setError(cause instanceof Error ? cause.message : String(cause)),
    );
  };
  const actions: PlanRowActions = {
    onOpen: open,
    onOpenCard: (cardKey) => {
      onClose();
      const item = cards.find((card) => card.cardKey === cardKey);
      if (item) onSelect?.(item);
    },
  };
  return (
    <BottomSheet
      visible
      onClose={onClose}
      detents={BOTTOM_SHEET_DEFAULT_DETENTS}
      testID="companion-live-plan-sheet"
      backdropAccessibilityLabel="Close Live Plan"
      bodyStyle={styles.body}
      header={
        <BottomSheetHeader
          title="Live Plan"
          subtitle={
            graph
              ? graph.graph.title
              : farm
                ? 'No plan graph tracks this session yet'
                : 'Plan graphs need a farm connection'
          }
          actions={
            graph ? (
              <Pressable
                testID="companion-live-plan-open-graph"
                accessibilityRole="link"
                style={nativeStyles.compactAction}
                onPress={() => open({ kind: 'graph', graphId: graph.graph.id })}
              >
                <Text style={styles.jumpText}>Plan</Text>
              </Pressable>
            ) : null
          }
          closeLabel="Close"
          closeTestID="companion-live-plan-close"
          onClose={onClose}
        />
      }
    >
      {error ? (
        <Text testID="companion-live-plan-error" style={styles.error}>
          {error}
        </Text>
      ) : null}
      {sections.goal ? (
        <Text
          testID="companion-live-plan-goal"
          style={[styles.goal, { color: TONE_COLOR[sections.goal.tone] }]}
        >
          {sections.goal.label} · {sections.goal.detail}
        </Text>
      ) : null}
      <BottomSheetScrollView contentContainerStyle={styles.list}>
        <Section
          id="needs-call"
          title="Needs your call"
          rows={sections.needsYourCall}
          hidden={sections.hidden.needsYourCall}
          empty="Nothing waiting on you"
          actions={actions}
        />
        <Section
          id="in-flight"
          title="In flight"
          rows={sections.inFlight}
          hidden={sections.hidden.inFlight}
          empty="Nothing running"
          actions={actions}
        />
        <Section
          id="up-next"
          title="Dependencies & up next"
          rows={sections.upNext}
          hidden={sections.hidden.upNext}
          empty="Nothing queued"
          actions={actions}
        />
        <Pressable
          testID="companion-live-plan-shipped"
          accessibilityRole="button"
          accessibilityState={{ expanded: showShipped }}
          onPress={() => setShowShipped((shown) => !shown)}
        >
          <Text style={styles.sectionTitle}>Shipped today ({sections.shippedToday.count})</Text>
        </Pressable>
        {showShipped ? <Text style={styles.empty}>{sections.shippedToday.summary}</Text> : null}
        {showShipped
          ? sections.shippedToday.recent.map((row) => (
              <PlanRow key={row.key} row={row} actions={actions} />
            ))
          : null}
      </BottomSheetScrollView>
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  body: { gap: spacing.sm, paddingHorizontal: spacing.xl, paddingTop: spacing.md },
  list: { gap: spacing.md, paddingBottom: spacing.md },
  section: { gap: spacing.xs },
  sectionTitle: { color: colors.textPrimary, fontSize: fonts.sizeSm, fontWeight: '800' },
  empty: { color: colors.textMuted, fontSize: fonts.sizeXs },
  error: { color: colors.statusFail, fontSize: fonts.sizeXs },
  goal: { fontFamily: fonts.mono, fontSize: fonts.sizeXs },
  group: { color: colors.textSecondary, fontSize: fonts.sizeXs, fontWeight: '700' },
  row: {
    backgroundColor: colors.bgCard,
    borderRadius: radii.md,
    gap: spacing.sm,
    padding: spacing.sm,
  },
  rowMain: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm },
  jumps: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.md, paddingLeft: spacing.xl },
  jump: {
    borderColor: colors.accentHover,
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  jumpText: { color: colors.textPrimary, fontSize: fonts.sizeXs, fontWeight: '700' },
  dot: { borderRadius: 4, height: 8, width: 8 },
  rowBody: { flex: 1, gap: 2 },
  rowLabel: { color: colors.textPrimary, fontSize: fonts.sizeXs, fontWeight: '700' },
  rowDetail: { color: colors.textMuted, fontSize: fonts.sizeXs },
  badge: { fontFamily: fonts.mono, fontSize: fonts.sizeXs, fontWeight: '700' },
});
