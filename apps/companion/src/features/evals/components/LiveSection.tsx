import React from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  evalFixRoundsLabel,
  evalGroupIdentityView,
  evalRunFixRounds,
  type EvalRunGroup,
  evalRunIdentityView,
  isTerminalRunStatus,
  runDisplayTitle,
  type RunListRow,
} from '@farmslot/protocol';

import { EvalRunIdentity } from '../../../components/EvalRunIdentity';
import { evalsStyles as styles } from '../styles/evals.styles';
import type { EvalsSectionModel } from '../use-evals-controller';

import { EvalsMatchCount } from './EvalsFilterStatus';

function statusStyle(status: RunListRow['status']) {
  if (!isTerminalRunStatus(status)) return styles.pillActive;
  return status === 'failed' || status === 'cancelled' ? styles.pillFailed : styles.pillDone;
}

function ArmRow({ run, onPress }: { run: RunListRow; onPress: () => void }) {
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
    </Pressable>
  );
}

type LiveModel = EvalsSectionModel<
  'rows' | 'runsLoading',
  'openRun' | 'openFamily' | 'clearFilters'
>;

function GroupCard({
  group,
  actions,
}: {
  group: EvalRunGroup<RunListRow>;
  actions: LiveModel['actions'];
}) {
  const [first] = group.runs;
  const identity = evalGroupIdentityView(first);
  return (
    <View testID="evals-live-group" style={styles.card}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Open run family"
        onPress={() => actions.openFamily(first.familyId)}
      >
        <Text style={styles.heading}>{runDisplayTitle(first).title}</Text>
        {identity ? <EvalRunIdentity view={identity} /> : null}
        <Text style={styles.body}>
          {group.runs.length} {group.kind === 'trial' ? 'trial' : 'held candidate'}
          {group.runs.length === 1 ? '' : 's'}, {group.active} active
        </Text>
      </Pressable>
      {group.runs.map((run) => (
        <ArmRow key={run.id} run={run} onPress={() => actions.openRun(run.id)} />
      ))}
    </View>
  );
}

export function LiveSection({ state, filters, actions }: LiveModel) {
  const { groups, shown, total, noun } = state.rows;
  if (!total)
    return (
      <Text testID="evals-live-empty" style={styles.body}>
        {state.runsLoading ? 'Reading eval trials…' : 'No active or recent eval trials.'}
      </Text>
    );
  return (
    <View testID="evals-live" style={styles.section}>
      <EvalsMatchCount
        shown={shown}
        total={total}
        noun={noun}
        filtered={filters.active}
        onClear={actions.clearFilters}
      />
      {groups.map((group) => (
        <GroupCard key={group.key} group={group} actions={actions} />
      ))}
    </View>
  );
}
