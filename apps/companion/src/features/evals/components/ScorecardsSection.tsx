import React from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  evalBenchArmText,
  evalBenchReviewsText,
  type EvalBenchRollup,
  evalBenchRollups,
  evalBenchVerdictText,
  formatHarnessModelLabel,
  resolveEvalHarnessIdentity,
} from '@farmslot/protocol';

import { evalsStyles as styles } from '../styles/evals.styles';
import type { EvalsScreenModel } from '../use-evals-controller';

const RECENT_TRIALS = 20;

const usd = (value: number | null) => (value == null ? 'unmetered' : `$${value.toFixed(2)}`);

function RollupCard({ row }: { row: EvalBenchRollup }) {
  const reviews = evalBenchReviewsText(row);
  return (
    <View testID="evals-scorecard" style={styles.card}>
      <View style={styles.spread}>
        <Text style={[styles.title, styles.grow]}>
          {row.harnessId ? `${row.harnessId} × ${row.model}` : row.model}
        </Text>
        <Text style={styles.total}>
          {row.solved}/{row.scored}
        </Text>
      </View>
      <Text style={styles.body}>
        {row.problemType} · {evalBenchArmText(row)}
      </Text>
      <Text style={styles.figure}>
        {reviews ? `${reviews} · ` : ''}
        {row.mergeable}/{row.mergeabilityKnown} mergeable · {row.trials}{' '}
        {row.trials === 1 ? 'trial' : 'trials'} · {usd(row.pricedTrials ? row.costUsd : null)}
      </Text>
    </View>
  );
}

function Comparison({ state }: Pick<EvalsScreenModel, 'state'>) {
  const { data, error } = state.comparison;
  if (!state.compared.length) return null;
  if (!data)
    return (
      <Text style={error ? styles.error : styles.body}>
        {error ? error.message : 'Reading comparison…'}
      </Text>
    );
  return (
    <View testID="evals-comparison" style={[styles.card, styles.cardSelected]}>
      <Text style={styles.heading}>{data.item}</Text>
      {data.trials.map(({ trial }) => (
        <View key={trial.runId} style={styles.arm}>
          <Text style={styles.title}>
            {formatHarnessModelLabel(resolveEvalHarnessIdentity(trial).id, trial.model)}
          </Text>
          <Text style={styles.body}>{evalBenchArmText(trial)}</Text>
          <Text style={styles.figure}>{evalBenchVerdictText(trial)}</Text>
          <Text style={styles.body}>
            Merged output: {trial.verdictVsMerged ?? 'unjudged'} · {trial.usage.turns ?? '—'} turns
            · {usd(trial.usage.costUsd)}
          </Text>
        </View>
      ))}
    </View>
  );
}

export function ScorecardsSection({ state, actions }: EvalsScreenModel) {
  const { data, error } = state.bench;
  if (!data)
    return (
      <Text style={error ? styles.error : styles.body}>
        {error ? error.message : 'Reading scorecards…'}
      </Text>
    );
  if (!data.configured)
    return <Text style={styles.body}>No benchmark dataset is connected to this gateway.</Text>;
  return (
    <View testID="evals-scorecards" style={styles.section}>
      <Text style={styles.body}>Solved trials against the original before review.</Text>
      {evalBenchRollups(data.trials).map((row) => (
        <RollupCard
          key={[row.problemType, row.harnessId, row.modelId, evalBenchArmText(row)].join('|')}
          row={row}
        />
      ))}
      <Text style={styles.heading}>Compare trials</Text>
      <Comparison state={state} />
      {data.trials.slice(0, RECENT_TRIALS).map((trial) => {
        const selected = state.compared.includes(trial.runId);
        return (
          <Pressable
            key={trial.runId}
            testID={`evals-trial-${trial.runId}`}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            style={[styles.card, selected && styles.cardSelected]}
            onPress={() => actions.toggleCompared(trial.runId)}
          >
            <Text style={styles.title}>{trial.item}</Text>
            <Text style={styles.body}>
              {trial.model} · {evalBenchArmText(trial)} · {evalBenchVerdictText(trial)}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
