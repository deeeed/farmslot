import React from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';

import {
  availableInspectorPanes,
  resolveActiveInspectorPane,
  WORKBENCH_ARCHETYPE_LABELS,
  WORKBENCH_PANE_LABELS,
  type WorkbenchChildSummary,
  type WorkbenchGetResult,
  type WorkbenchInspectorPane,
  type WorkbenchRecord,
} from '@farmslot/protocol';

import { inspectorPaneLines } from '../../../lib/workbench-inspector';
import { attentionLabel, sessionRowView } from '../../../lib/workbench-sessions';
import { workerCardsStyles as styles } from '../styles/worker-cards.styles';
import { workersScreenStyles as screenStyles } from '../styles/workers-screen.styles';
import type { WorkbenchInspector } from '../use-workbench-inspector';

import { SessionStatusBadge } from './SessionStatusBadge';

/** The selected session's attached layers, read-only: it is answered and driven on its own screen. */
export const WorkbenchInspectorCard = React.memo(function WorkbenchInspectorCard({
  inspector,
  onOpen,
}: {
  inspector: WorkbenchInspector;
  onOpen: (record: WorkbenchRecord) => void;
}) {
  const { error, result } = inspector;
  const record = result?.record;
  const view = record && sessionRowView(record);
  return (
    <View testID="sessions-inspector" style={styles.copilotCard}>
      <View style={styles.workerTopRow}>
        <Text style={styles.workerTitle} numberOfLines={2}>
          {record?.title ?? 'Session details'}
        </Text>
        {view?.state ? <SessionStatusBadge label={view.state} tone={view.tone} /> : null}
        <Pressable
          testID="sessions-inspector-close"
          accessibilityRole="button"
          style={screenStyles.refreshButton}
          onPress={inspector.close}
        >
          <Text style={screenStyles.refreshText}>Close</Text>
        </Pressable>
      </View>
      {error ? <Text style={styles.attentionText}>{error}</Text> : null}
      {result ? (
        <InspectorBody inspector={inspector} result={result} onOpen={onOpen} />
      ) : error ? null : (
        <Text style={styles.workerStatus}>Reading details…</Text>
      )}
    </View>
  );
});

function InspectorBody({
  inspector,
  result: { detail, record },
  onOpen,
}: {
  inspector: WorkbenchInspector;
  result: WorkbenchGetResult;
  onOpen: (record: WorkbenchRecord) => void;
}) {
  const { context } = sessionRowView(record);
  const reason = record.attention.direct?.reason;
  const pane = resolveActiveInspectorPane(record, inspector.pane);
  return (
    <>
      <Text style={styles.workerRef} numberOfLines={2}>
        {[WORKBENCH_ARCHETYPE_LABELS[record.archetype], context].filter(Boolean).join(' · ')}
      </Text>
      {reason ? (
        <Text testID="sessions-inspector-attention" style={styles.attentionText}>
          Needs you: {attentionLabel(reason)}. Open it to answer.
        </Text>
      ) : null}
      <PaneTabs record={record} active={pane} onSelect={inspector.setPane} />
      {pane === 'children' ? (
        <InspectorChildren items={detail.children} onInspect={inspector.inspect} />
      ) : pane ? (
        inspectorPaneLines(pane, record, detail).map((line, index) => (
          <Text key={index} style={styles.workerStatus}>
            {line}
          </Text>
        ))
      ) : null}
      {record.foreignRedacted ? null : (
        <View style={styles.watchActionRow}>
          <Pressable
            testID="sessions-inspector-open"
            accessibilityRole="button"
            style={styles.timelineChip}
            onPress={() => onOpen(record)}
            hitSlop={6}
          >
            <Text style={styles.timelineChipText}>Open</Text>
          </Pressable>
        </View>
      )}
    </>
  );
}

function PaneTabs({
  record,
  active,
  onSelect,
}: {
  record: WorkbenchRecord;
  active: WorkbenchInspectorPane | '';
  onSelect: (pane: WorkbenchInspectorPane) => void;
}) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={styles.inspectorTabs}
      contentContainerStyle={styles.inspectorTabRow}
    >
      {availableInspectorPanes(record).map((pane) => (
        <Pressable
          key={pane}
          testID={`sessions-inspector-pane-${pane}`}
          accessibilityRole="tab"
          accessibilityState={{ selected: pane === active }}
          style={[screenStyles.chip, pane === active && screenStyles.filterButtonActive]}
          onPress={() => onSelect(pane)}
        >
          <Text
            style={[
              screenStyles.filterButtonText,
              pane === active && screenStyles.filterButtonTextActive,
            ]}
          >
            {WORKBENCH_PANE_LABELS[pane]}
          </Text>
        </Pressable>
      ))}
    </ScrollView>
  );
}

function InspectorChildren({
  items,
  onInspect,
}: {
  items: readonly WorkbenchChildSummary[];
  onInspect: WorkbenchInspector['inspect'];
}) {
  if (!items.length) return <Text style={styles.workerStatus}>No child sessions or runs.</Text>;
  return items.map((child) => (
    <Pressable
      key={child.key}
      testID={`sessions-inspector-child-${child.key}`}
      accessibilityRole="button"
      onPress={() => onInspect(child.key)}
    >
      <Text style={styles.inspectorChild}>
        {[
          WORKBENCH_ARCHETYPE_LABELS[child.archetype],
          child.title,
          child.state,
          child.attentionReason && `needs you: ${attentionLabel(child.attentionReason)}`,
        ]
          .filter(Boolean)
          .join(' · ')}
      </Text>
    </Pressable>
  ));
}
