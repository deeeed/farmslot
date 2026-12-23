import { useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import {
  Methods,
  nativeSessionObservableWorkView,
  type NativeSessionWorkReadResult,
  type WorkbenchGetResult,
  workbenchRowKey,
  type WorkPanelTab,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';
import {
  type HeldWork,
  heldWorkDetail,
  holdWork,
  pickedWork,
  WORK_STEP_TONES,
  workAskOutcome,
  workDetailProblem,
  type WorkHistoryItem,
  workHistoryItems,
  workInspectorHeader,
  workReadParams,
  workTabs,
} from '@farmslot/protocol/native-session-models';

import { BOTTOM_SHEET_DEFAULT_DETENTS } from '../../../components/bottom-sheet-model';
import {
  BottomSheet,
  BottomSheetHeader,
  BottomSheetScrollView,
} from '../../../components/BottomSheet';
import { SegmentedControl } from '../../../components/ui/SegmentedControl';
import { useResourceQuery } from '../../../hooks/useResourceQuery';
import { colors, radii, spacing } from '../../../lib/theme';
import { useWorkspaceRenderAccess } from '../../../lib/use-workspace-render-access';

import type { NativeWorkInspectorButtonProps } from './NativeWorkInspectorButton';
import {
  AskOptions,
  GitTab,
  HealthTab,
  Pill,
  ProofsTab,
  StepsTab,
  TONE_COLOR,
  workInspectorStyles as shared,
  type WorkInspectorTabProps,
} from './NativeWorkInspectorTabs';

interface SheetProps extends NativeWorkInspectorButtonProps {
  visible: boolean;
  tab: WorkPanelTab;
  onTab: (tab: WorkPanelTab) => void;
  onClose: () => void;
}

/**
 * The unit's detail, read by its own node, and the gateway's links of the chat. Both read again
 * when the chat's live row says something moved, never on a timer.
 */
function useWorkDetail(
  { session, work }: NativeWorkInspectorButtonProps,
  tab: WorkPanelTab,
  picked: string | undefined,
) {
  const { revision } = workReadParams(session, work);
  const { id: sessionId, executionNodeId } = session;
  // Kept while the next revision loads, so an update never blanks the sheet.
  const [held, setHeld] = useState<{ answer?: NativeSessionWorkReadResult; value: HeldWork }>({
    value: {},
  });
  const shown = pickedWork(work, picked, held.value);
  const unitId = shown.id === work.id ? undefined : shown.id;
  const query = useMemo(
    () =>
      resourceQuery<NativeSessionWorkReadResult>(Methods.NATIVE_SESSION_WORK_READ, {
        sessionId,
        executionNodeId,
        revision,
        unitId,
      }),
    [executionNodeId, revision, sessionId, unitId],
  );
  const read = useResourceQuery(query);
  // An answer without a unit counts too: the node has none to show any more.
  if (read.data && read.data !== held.answer)
    setHeld({ answer: read.data, value: holdWork(read.data) });
  const farm = useWorkspaceRenderAccess() === 'farm';
  const linksQuery = useMemo(
    () =>
      farm && tab === 'git'
        ? resourceQuery<WorkbenchGetResult>(Methods.WORKBENCH_GET, {
            key: workbenchRowKey({ entity: 'native', executionNodeId, sessionId }),
          })
        : undefined,
    [executionNodeId, farm, sessionId, tab],
  );
  const links = useResourceQuery(linksQuery).data?.detail;
  return {
    shown,
    unitId,
    detail: heldWorkDetail(shown, held.value.detail),
    history: workHistoryItems(work, held.value.history, shown.id),
    links,
    problem: workDetailProblem(read.error?.message, executionNodeId),
  };
}

/** Every unit of the chat, one press each. */
function HistoryPicker({
  items,
  onPick,
}: {
  items: readonly WorkHistoryItem[];
  onPick: (id: string) => void;
}) {
  if (!items.length) return null;
  return (
    <ScrollView
      testID="companion-work-history"
      nestedScrollEnabled
      style={styles.history}
      contentContainerStyle={styles.historyList}
    >
      {items.map((item) => (
        <Pressable
          key={item.id}
          testID={`companion-work-unit-${item.id}`}
          accessibilityRole="button"
          accessibilityLabel={`${item.title}: ${item.stateLabel}`}
          accessibilityState={{ selected: item.selected }}
          style={[styles.unit, item.selected && styles.unitSelected]}
          onPress={() => onPick(item.id)}
        >
          <Text style={[shared.text, styles.unitTitle]} numberOfLines={1}>
            {item.title}
          </Text>
          <Text style={shared.muted}>
            {[item.current ? 'Current' : '', item.counts].filter(Boolean).join(' ')}
          </Text>
          <Text style={[shared.muted, { color: TONE_COLOR[item.tone] }]}>{item.stateLabel}</Text>
        </Pressable>
      ))}
    </ScrollView>
  );
}

function WorkInspectorBody(props: SheetProps & { onRollOverAfterClose?: () => void }) {
  const { session, analytics, activeToolName, tab, onTab, onClose } = props;
  // A past unit picked in the switcher. The current one is never named, so it can move on.
  const [picked, setPicked] = useState<string>();
  const {
    shown: work,
    unitId,
    detail,
    history,
    links,
    problem,
  } = useWorkDetail(props, tab, picked);
  const header = workInspectorHeader(work, detail, session.executionNodeId);
  const { proof, openAsk, segments } = header;
  const prs = links?.prs.length ?? session.workLinks?.prs.length ?? 0;
  const tabProps: WorkInspectorTabProps = {
    session,
    work,
    unitId,
    detail,
    links,
    analytics,
    activeToolName,
    now: Date.now(),
    onClose,
    onRollOver: props.onRollOverAfterClose,
  };
  return (
    <>
      {/* The sheet's title names the current unit. */}
      {unitId ? <Text style={shared.strong}>{work.title}</Text> : null}
      <View style={shared.row}>
        <Pill testID="companion-work-state" tone={header.stateTone} label={header.stateLabel} />
        {proof ? (
          <Pill testID="companion-work-proof" tone={proof.tone} label={proof.label} />
        ) : null}
        <Text style={shared.muted}>{header.place}</Text>
      </View>
      {segments ? (
        <View style={styles.segments}>
          {segments.map((status, index) => (
            <View
              key={index}
              style={[styles.segment, { backgroundColor: TONE_COLOR[WORK_STEP_TONES[status]] }]}
            />
          ))}
        </View>
      ) : null}
      {openAsk ? (
        <ScrollView
          testID="companion-work-ask"
          nestedScrollEnabled
          style={styles.ask}
          contentContainerStyle={shared.card}
        >
          <Text style={[shared.strong, { color: TONE_COLOR.warn }]}>Needs decision</Text>
          <Text style={shared.text}>{openAsk.prompt}</Text>
          <AskOptions ask={openAsk} />
          <Text style={shared.muted}>
            {openAsk.reply
              ? workAskOutcome(openAsk)
              : 'Answer in the chat. Only the agent writes its unit.'}
          </Text>
        </ScrollView>
      ) : null}
      <HistoryPicker
        items={history}
        onPick={(id) => setPicked(id === props.work.id ? undefined : id)}
      />
      <SegmentedControl
        size="sm"
        options={workTabs(work, detail, prs).map(({ id, label, count }) => ({
          value: id,
          // The banner above already names an open question.
          label: count && id !== 'health' ? `${label} ${count}` : label,
          testID: `companion-work-tab-${id}`,
        }))}
        value={tab}
        onChange={onTab}
      />
      {problem ? (
        <Text testID="companion-work-problem" style={[shared.text, { color: TONE_COLOR.warn }]}>
          {problem}
        </Text>
      ) : null}
      <BottomSheetScrollView contentContainerStyle={styles.list}>
        {/* Keyed: another unit never inherits an open step or preview. */}
        {tab === 'steps' ? <StepsTab key={work.id} {...tabProps} /> : null}
        {tab === 'proofs' ? <ProofsTab key={work.id} {...tabProps} /> : null}
        {tab === 'git' ? <GitTab {...tabProps} /> : null}
        {tab === 'health' ? <HealthTab {...tabProps} /> : null}
      </BottomSheetScrollView>
    </>
  );
}

export function NativeWorkInspectorSheet(props: SheetProps) {
  const { work, visible, onClose, onRollOver } = props;
  const { counts, label } = nativeSessionObservableWorkView(work);
  // iOS refuses a second modal while this one is still up.
  const rollOverOnDismiss = useRef(false);
  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      onDismiss={() => {
        if (!rollOverOnDismiss.current) return;
        rollOverOnDismiss.current = false;
        onRollOver?.();
      }}
      detents={BOTTOM_SHEET_DEFAULT_DETENTS}
      testID="companion-work-inspector-sheet"
      backdropAccessibilityLabel="Close Work Inspector"
      bodyStyle={styles.body}
      header={
        <BottomSheetHeader
          title={work.title}
          subtitle={[counts, label].filter(Boolean).join(' · ')}
          closeLabel="Close"
          closeTestID="companion-work-inspector-close"
          onClose={onClose}
        />
      }
    >
      <WorkInspectorBody
        {...props}
        onRollOverAfterClose={
          onRollOver &&
          (() => {
            rollOverOnDismiss.current = true;
            onClose();
          })
        }
      />
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  body: { gap: spacing.sm, paddingHorizontal: spacing.xl, paddingTop: spacing.sm },
  list: { gap: spacing.md, paddingBottom: spacing.md },
  // A long history scrolls in place, so the tabs below it stay in reach.
  history: { flexGrow: 0, flexShrink: 0, maxHeight: 132 },
  historyList: { gap: spacing.xs },
  unit: {
    alignItems: 'center',
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 36,
    paddingHorizontal: spacing.md,
  },
  unitSelected: { borderColor: colors.accent },
  unitTitle: { flex: 1 },
  segments: { flexDirection: 'row', gap: 3 },
  segment: { borderRadius: 3, flex: 1, height: 5 },
  // The longest question scrolls in place, so the tabs below it stay in reach.
  ask: {
    borderColor: TONE_COLOR.warn,
    borderRadius: radii.md,
    borderWidth: 1,
    flexGrow: 0,
    flexShrink: 0,
    maxHeight: 200,
  },
});
