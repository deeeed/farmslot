// MANUAL-000245 Live Plan top sheet, loaded on first open so the conversation header stays light.
import { useRouter } from 'expo-router';
import { useMemo, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  buildLivePlanSections,
  livePlanGraphForSession,
  type LivePlanRow,
  type LivePlanSession,
  livePlanSessionTree,
  livePlanStartOfDay,
  type LivePlanTarget,
  type NativeSessionInfo,
} from '@farmslot/protocol';

import { useResourceQuery } from '../../../hooks/useResourceQuery';
import { getResourceNativeOwnerId } from '../../../lib/resource-cache';
import { createStandaloneNativeListQuery } from '../../../lib/sessions-screen';
import { colors, fonts, radii, spacing } from '../../../lib/theme';
import { useWorkspaceRenderAccess } from '../../../lib/use-workspace-render-access';
import { useRunStore } from '../../../store/runs';
import { openLivePlanTarget } from '../../planning/live-plan-navigation';
import { workGraphsPlanningQuery } from '../../planning/planning-resources';
import { nativeStyles } from '../styles/native-conversation.styles';

const TONE_COLOR: Readonly<Record<LivePlanRow['tone'], string>> = {
  attention: colors.statusWarn,
  active: colors.accent,
  muted: colors.textMuted,
  success: colors.statusOk,
};

function PlanRow({ row, onOpen }: { row: LivePlanRow; onOpen: (target: LivePlanTarget) => void }) {
  const target = row.target;
  return (
    <Pressable
      testID={`companion-live-plan-row-${row.key}`}
      accessibilityRole={target ? 'link' : undefined}
      disabled={!target}
      style={styles.row}
      onPress={target ? () => onOpen(target) : undefined}
    >
      <View style={[styles.dot, { backgroundColor: TONE_COLOR[row.tone] }]} />
      <View style={styles.rowBody}>
        <Text style={styles.rowLabel} numberOfLines={1}>
          {row.label}
        </Text>
        {row.detail ? (
          <Text style={styles.rowDetail} numberOfLines={2}>
            {row.detail}
          </Text>
        ) : null}
      </View>
      {row.badge ? (
        <Text style={[styles.badge, { color: TONE_COLOR[row.tone] }]}>{row.badge}</Text>
      ) : null}
    </Pressable>
  );
}

function Section({
  id,
  title,
  rows,
  empty,
  onOpen,
}: {
  id: string;
  title: string;
  rows: readonly LivePlanRow[];
  empty: string;
  onOpen: (target: LivePlanTarget) => void;
}) {
  return (
    <View style={styles.section} testID={`companion-live-plan-${id}`}>
      <Text style={styles.sectionTitle}>
        {title} ({rows.length})
      </Text>
      {rows.length ? (
        rows.map((row) => <PlanRow key={row.key} row={row} onOpen={onOpen} />)
      ) : (
        <Text style={styles.empty}>{empty}</Text>
      )}
    </View>
  );
}

/** Live sections for the open session: its graph, ADR-079 child sessions and their runs. */
function useLivePlanSections(session: NativeSessionInfo) {
  const access = useWorkspaceRenderAccess();
  const farm = access === 'farm';
  const graphs = useResourceQuery(farm ? workGraphsPlanningQuery : undefined).data?.graphs;
  const inventoryQuery = useMemo(
    () => createStandaloneNativeListQuery(getResourceNativeOwnerId()),
    [],
  );
  const inventory = useResourceQuery(inventoryQuery).data?.sessions;
  const runs = useRunStore((state) => state.runs);
  const graph = useMemo(() => livePlanGraphForSession(graphs, session.id), [graphs, session.id]);
  const sections = useMemo(() => {
    const known: LivePlanSession[] = [
      session,
      ...(inventory ?? []).filter((item) => item.id !== session.id),
    ];
    return buildLivePlanSections({
      graph,
      sessions: livePlanSessionTree(known, session.id),
      runs,
      startOfDayMs: livePlanStartOfDay(Date.now()),
    });
  }, [graph, inventory, runs, session]);
  return { farm, graph, sections };
}

export function NativeLivePlanSheet({
  session,
  onClose,
}: {
  session: NativeSessionInfo;
  onClose: () => void;
}) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { farm, graph, sections } = useLivePlanSections(session);
  const [showShipped, setShowShipped] = useState(false);
  const [error, setError] = useState('');
  const open = (target: LivePlanTarget) => {
    // A PR opens outside the app; keep the sheet so a failed hand-off can be shown here.
    if (target.kind !== 'pr') onClose();
    openLivePlanTarget(router, target, (cause) =>
      setError(cause instanceof Error ? cause.message : String(cause)),
    );
  };
  return (
    <Modal transparent visible statusBarTranslucent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.shade} onPress={onClose}>
        <Pressable
          testID="companion-live-plan-sheet"
          style={[styles.sheet, { paddingTop: insets.top + spacing.lg }]}
          onPress={() => undefined}
        >
          <View style={nativeStyles.artifactsSheetHeader}>
            <View style={styles.rowBody}>
              <Text style={nativeStyles.heading}>Live Plan</Text>
              <Text style={styles.rowDetail} numberOfLines={1}>
                {graph
                  ? graph.graph.title
                  : farm
                    ? 'No plan graph tracks this session yet'
                    : 'Plan graphs need a farm connection'}
              </Text>
            </View>
            {graph ? (
              <Pressable
                testID="companion-live-plan-open-graph"
                accessibilityRole="link"
                style={nativeStyles.compactAction}
                onPress={() => open({ kind: 'graph', graphId: graph.graph.id })}
              >
                <Text style={nativeStyles.compactActionText}>Plan</Text>
              </Pressable>
            ) : null}
            <Pressable
              testID="companion-live-plan-close"
              accessibilityRole="button"
              style={nativeStyles.compactAction}
              onPress={onClose}
            >
              <Text style={nativeStyles.compactActionText}>Close</Text>
            </Pressable>
          </View>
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
          <ScrollView contentContainerStyle={styles.list}>
            <Section
              id="needs-call"
              title="Needs your call"
              rows={sections.needsYourCall}
              empty="Nothing waiting on you"
              onOpen={open}
            />
            <Section
              id="in-flight"
              title="In flight"
              rows={sections.inFlight}
              empty="Nothing running"
              onOpen={open}
            />
            <Section
              id="up-next"
              title="Dependencies & up next"
              rows={sections.upNext}
              empty="Nothing queued"
              onOpen={open}
            />
            <Pressable
              testID="companion-live-plan-shipped"
              accessibilityRole="button"
              accessibilityState={{ expanded: showShipped }}
              onPress={() => setShowShipped((shown) => !shown)}
            >
              <Text style={styles.sectionTitle}>Shipped today ({sections.shippedToday.count})</Text>
            </Pressable>
            {showShipped
              ? sections.shippedToday.recent.map((row) => (
                  <PlanRow key={row.key} row={row} onOpen={open} />
                ))
              : null}
          </ScrollView>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  shade: { flex: 1, backgroundColor: '#0008', justifyContent: 'flex-start' },
  sheet: {
    backgroundColor: colors.bgSurface,
    borderBottomLeftRadius: radii.lg,
    borderBottomRightRadius: radii.lg,
    gap: spacing.sm,
    maxHeight: '80%',
    padding: spacing.lg,
  },
  list: { gap: spacing.md, paddingBottom: spacing.md },
  section: { gap: spacing.xs },
  sectionTitle: { color: colors.textPrimary, fontSize: fonts.sizeSm, fontWeight: '800' },
  empty: { color: colors.textMuted, fontSize: fonts.sizeXs },
  error: { color: colors.statusFail, fontSize: fonts.sizeXs },
  goal: { fontFamily: fonts.mono, fontSize: fonts.sizeXs },
  row: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderRadius: radii.md,
    flexDirection: 'row',
    gap: spacing.sm,
    padding: spacing.sm,
  },
  dot: { borderRadius: 4, height: 8, width: 8 },
  rowBody: { flex: 1, gap: 2 },
  rowLabel: { color: colors.textPrimary, fontSize: fonts.sizeXs, fontWeight: '700' },
  rowDetail: { color: colors.textMuted, fontSize: fonts.sizeXs },
  badge: { fontFamily: fonts.mono, fontSize: fonts.sizeXs, fontWeight: '700' },
});
