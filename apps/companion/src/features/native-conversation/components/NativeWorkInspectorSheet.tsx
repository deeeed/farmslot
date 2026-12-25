import { useEffect, useMemo, useRef, useState } from 'react';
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
  pickWork,
  WORK_STEP_TONES,
  workAskOutcome,
  workDetailProblem,
  type WorkHistoryItem,
  workHistoryItems,
  workInspectorHeader,
  type WorkPick,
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
import { colors, fonts, radii, spacing } from '../../../lib/theme';
import { useWorkspaceRenderAccess } from '../../../lib/use-workspace-render-access';

import { GitTab } from './NativeWorkGitTab';
import type { NativeWorkInspectorButtonProps } from './NativeWorkInspectorButton';
import {
  AskOptions,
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
  /** Opens the unit's chat. Absent where that chat is already on screen. */
  onOpenChat?: () => void;
}

/**
 * The unit's detail, read by its own node, and the gateway's links of the chat. Both read again
 * when the chat's live row says something moved, never on a timer.
 */
function useWorkDetail(
  { session, work }: NativeWorkInspectorButtonProps,
  tab: WorkPanelTab,
  picked: WorkPick | undefined,
) {
  const { id: sessionId, executionNodeId } = session;
  // Kept while the next revision loads, so an update never blanks the sheet.
  const [held, setHeld] = useState<{ answer?: NativeSessionWorkReadResult; value: HeldWork }>({
    value: {},
  });
  const shown = pickedWork(work, picked?.id, held.value);
  const pick = shown.id === work.id ? undefined : picked;
  const { revision, unitId } = workReadParams(session, work, { pick });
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
    pick,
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

function WorkInspectorBody(props: SheetProps) {
  const { session, analytics, activeToolName, tab, onTab, onClose } = props;
  const [picked, setPicked] = useState<WorkPick>();
  const { shown: work, pick, detail, history, links, problem } = useWorkDetail(props, tab, picked);
  const header = workInspectorHeader(work, detail, session.executionNodeId);
  const { proof, openAsk, segments } = header;
  const prs = links?.prs.length ?? session.workLinks?.prs.length ?? 0;
  const tabProps: WorkInspectorTabProps = {
    session,
    work,
    pick,
    detail,
    links,
    analytics,
    activeToolName,
    now: Date.now(),
    onClose,
    onRollOver: props.onRollOver,
  };
  return (
    <>
      {/* The sheet's title names the current unit. */}
      {pick ? (
        <Text testID="companion-work-unit-title" style={[shared.text, shared.strong]}>
          {work.title}
        </Text>
      ) : null}
      <View style={styles.status}>
        <View style={[shared.row, shared.grow]}>
          <Pill testID="companion-work-state" tone={header.stateTone} label={header.stateLabel} />
          {proof ? (
            <Pill testID="companion-work-proof" tone={proof.tone} label={proof.label} />
          ) : null}
          <Text style={shared.muted}>{header.place}</Text>
        </View>
        {props.onOpenChat ? (
          <Pressable
            testID="companion-work-open-chat"
            accessibilityRole="button"
            accessibilityLabel="Open chat"
            hitSlop={spacing.sm}
            style={styles.openChat}
            onPress={props.onOpenChat}
          >
            <Text style={styles.openChatText}>Open chat</Text>
          </Pressable>
        ) : null}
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
      <HistoryPicker items={history} onPick={(id) => setPicked(pickWork(props.work, id))} />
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
        {tab === 'git' ? <GitTab {...tabProps} onTab={onTab} /> : null}
        {tab === 'health' ? <HealthTab {...tabProps} /> : null}
      </BottomSheetScrollView>
    </>
  );
}

export function NativeWorkInspectorSheet(props: SheetProps) {
  const { work, visible, onClose, onRollOver, onOpenChat } = props;
  const { counts, label } = nativeSessionObservableWorkView(work);
  // iOS refuses a second modal while this one is still up.
  const onceDismissed = useRef<() => void>(undefined);
  // Reopened before it had left: what was to follow that close no longer applies.
  useEffect(() => {
    if (visible) onceDismissed.current = undefined;
  }, [visible]);
  const afterClose = (action?: () => void) =>
    action &&
    (() => {
      onceDismissed.current = action;
      onClose();
    });
  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      onDismiss={() => {
        const action = onceDismissed.current;
        onceDismissed.current = undefined;
        action?.();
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
        onRollOver={afterClose(onRollOver)}
        onOpenChat={afterClose(onOpenChat)}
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
  status: { alignItems: 'center', flexDirection: 'row', gap: spacing.md },
  openChat: {
    alignItems: 'center',
    backgroundColor: colors.accent,
    borderRadius: radii.pill,
    flexShrink: 0,
    justifyContent: 'center',
    minHeight: 36,
    paddingHorizontal: spacing.lg,
  },
  openChatText: { color: colors.bgBase, fontSize: fonts.sizeSm, fontWeight: '700' },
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
