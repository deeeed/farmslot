import React, { memo } from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  evalFixRoundsLabel,
  evalGroupIdentityView,
  type EvalLiveGroup,
  type EvalRelaunch,
  evalRunFixRounds,
  evalRunIdentityView,
  type EvalSetupField,
  isTerminalRunStatus,
  type RunListRow,
} from '@farmslot/protocol';

import { EvalRunIdentity } from '../../../components/EvalRunIdentity';
import type { EvalsLiveItem } from '../evals-lists';
import { evalsStyles as styles } from '../styles/evals.styles';
import type { EvalsSectionModel } from '../use-evals-controller';

import { EvalsMatchCount } from './EvalsFilterStatus';

function statusStyle(status: RunListRow['status']) {
  if (!isTerminalRunStatus(status)) return styles.pillActive;
  return status === 'failed' || status === 'cancelled' ? styles.pillFailed : styles.pillDone;
}

function ArmRow({
  run,
  relaunch,
  onPress,
}: {
  run: RunListRow;
  relaunch: EvalRelaunch | undefined;
  onPress: () => void;
}) {
  const identity = evalRunIdentityView(run);
  const rounds = evalRunFixRounds(run);
  const { metrics } = run;
  const name =
    [metrics.runner, metrics.actualModel ?? metrics.model].filter(Boolean).join(' / ') || run.id;
  return (
    <Pressable
      testID={`evals-arm-${run.id}`}
      accessibilityRole="button"
      accessibilityLabel={`Open run ${name}`}
      style={styles.arm}
      onPress={onPress}
    >
      <Text style={styles.title}>{identity?.trialLabel || run.variant || name}</Text>
      <Text style={styles.body}>{name}</Text>
      <View style={styles.row}>
        <Text style={statusStyle(run.status)}>{run.status}</Text>
        {identity?.arm ? <Text style={styles.pill}>{identity.arm}</Text> : null}
        {rounds ? (
          <Text testID="evals-fix-rounds" style={styles.pill}>
            {evalFixRoundsLabel(rounds)}
          </Text>
        ) : null}
      </View>
      {relaunch ? <RelaunchStrip relaunch={relaunch} /> : null}
    </Pressable>
  );
}

type LiveModel = EvalsSectionModel<
  'rows' | 'runsLoading',
  'openRun' | 'openFamily' | 'clearFilters' | 'setGroupOpen'
>;

const FIELD_LABELS: Record<EvalSetupField, string> = {
  runner: 'Runner',
  model: 'Model',
  effort: 'Effort',
  recipes: 'Recipes',
  skills: 'Skills',
  harness: 'Harness',
};

/** What changed since the case last ran. */
function RelaunchStrip({ relaunch }: { relaunch: EvalRelaunch }) {
  const { priorRunId, changes } = relaunch;
  return (
    <View testID="evals-relaunch" style={styles.relaunch}>
      {changes.length ? (
        changes.map(({ field, from, to }) => (
          <Text key={field} style={styles.body}>
            <Text style={styles.changeField}>{FIELD_LABELS[field]}</Text> {from} →{' '}
            <Text style={styles.changeValue}>{to}</Text>
          </Text>
        ))
      ) : (
        <Text style={styles.body}>Same setup as run {priorRunId.slice(0, 8)}</Text>
      )}
    </View>
  );
}

function GroupHeading({
  group,
  open,
  actions,
}: {
  group: EvalLiveGroup;
  open: boolean;
  actions: LiveModel['actions'];
}) {
  const [first] = group.runs;
  const identity = evalGroupIdentityView(first);
  const batches = new Set(group.runs.map(({ familyId }) => familyId)).size;
  return (
    <View testID="evals-live-group" style={[styles.card, styles.group, open && styles.groupOpen]}>
      <Pressable
        testID={`evals-fold-${group.id}`}
        accessibilityRole="button"
        accessibilityLabel={`${group.title}, ${group.counts}`}
        accessibilityState={{ expanded: open }}
        style={styles.fold}
        onPress={() => actions.setGroupOpen(group.id, !open)}
      >
        <Text style={styles.heading}>{open ? '▾' : '▸'}</Text>
        <View style={styles.grow}>
          <Text style={styles.heading}>{group.title}</Text>
          <Text style={styles.body}>{group.counts}</Text>
        </View>
      </Pressable>
      {identity ? <EvalRunIdentity view={identity} /> : null}
      {batches === 1 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open run family"
          hitSlop={10}
          onPress={() => actions.openFamily(first.familyId)}
        >
          <Text style={styles.link}>Open family</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/** One row of the live list. */
export const LiveRow = memo(function LiveRow({
  item,
  actions,
}: {
  item: EvalsLiveItem;
  actions: LiveModel['actions'];
}) {
  if (item.kind === 'group')
    return <GroupHeading group={item.group} open={item.open} actions={actions} />;
  const { run, relaunch, last } = item;
  return (
    <View style={[styles.groupBody, last && styles.groupEnd]}>
      <ArmRow run={run} relaunch={relaunch} onPress={() => actions.openRun(run.id)} />
    </View>
  );
});

/** Above the live rows: how many match, or why there are none. */
export function LiveSectionHeader({ state, filters, actions }: LiveModel) {
  const { shown, total, noun } = state.rows;
  if (!total)
    return (
      <Text testID="evals-live-empty" style={styles.body}>
        {state.runsLoading ? 'Reading eval trials…' : 'No active or recent eval trials.'}
      </Text>
    );
  return (
    <EvalsMatchCount
      shown={shown}
      total={total}
      noun={noun}
      filtered={filters.active}
      onClear={actions.clearFilters}
    />
  );
}
