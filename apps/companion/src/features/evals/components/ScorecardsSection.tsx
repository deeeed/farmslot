import React from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  evalBenchArchiveNotice,
  evalBenchArmText,
  evalBenchReviewsText,
  type EvalBenchRollup,
  evalBenchRollups,
  evalBenchVerdictText,
  type EvalLiveRollup,
  evalLiveRollupView,
  formatHarnessModelLabel,
  resolveEvalHarnessIdentity,
} from '@farmslot/protocol';

import { evalsStyles as styles } from '../styles/evals.styles';
import type { EvalsSectionModel } from '../use-evals-controller';

import { EvalsMatchCount } from './EvalsFilterStatus';

type ScorecardsModel = EvalsSectionModel<
  'rows' | 'compared' | 'comparison' | 'bench',
  'clearFilters' | 'toggleCompared'
>;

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

function Comparison({ state }: Pick<ScorecardsModel, 'state'>) {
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

function LiveRollupCard({ row }: { row: EvalLiveRollup }) {
  const view = evalLiveRollupView(row);
  return (
    <View testID="evals-live-scorecard" style={styles.card}>
      <Text style={styles.title}>{view.title}</Text>
      <Text style={styles.body}>
        {row.profile} · {view.arm}
      </Text>
      <Text style={styles.figure}>{view.counts}</Text>
      <Text style={styles.body}>{view.review}</Text>
      <Text style={styles.body}>{view.cost}</Text>
    </View>
  );
}

/** Trials this gateway ran itself. They stay up whatever happens to the imported archive. */
function LiveTrials({ rows }: { rows: readonly EvalLiveRollup[] }) {
  if (!rows.length) return null;
  return (
    <View testID="evals-live-scorecards" style={styles.section}>
      <View>
        <Text style={styles.heading}>Live trials</Text>
        <Text style={styles.body}>Trials this gateway ran, by profile, recipes and model.</Text>
      </View>
      {rows.map((row) => (
        <LiveRollupCard key={row.key} row={row} />
      ))}
    </View>
  );
}

function BenchArchive(model: ScorecardsModel) {
  const { bench, rows } = model.state;
  const notice = evalBenchArchiveNotice(bench);
  return (
    <>
      {notice ? (
        <View testID="evals-bench-notice" style={styles.notice}>
          <Text style={styles.title}>Benchmark archive</Text>
          <Text style={styles.body}>{notice}</Text>
        </View>
      ) : null}
      {!bench.data && !notice ? <Text style={styles.body}>Reading benchmark archive…</Text> : null}
      {rows.trials.length ? (
        <BenchRecords {...model} saved={Boolean(notice)} />
      ) : (
        // A shared comparison stays up when the search hides every record.
        <Comparison state={model.state} />
      )}
    </>
  );
}

function BenchRecords({ state, actions, saved }: ScorecardsModel & { saved: boolean }) {
  const { trials } = state.rows;
  return (
    <View testID="evals-scorecards" style={styles.section}>
      <View>
        <Text style={styles.heading}>
          {saved ? 'Benchmark records read earlier' : 'Benchmark archive'}
        </Text>
        <Text style={styles.body}>
          Imported records. Solved trials against the original before review.
        </Text>
      </View>
      {evalBenchRollups(trials).map((row) => (
        <RollupCard
          key={[row.problemType, row.harnessId, row.modelId, evalBenchArmText(row)].join('|')}
          row={row}
        />
      ))}
      <Text style={styles.heading}>Compare trials</Text>
      <Comparison state={state} />
      {trials.slice(0, RECENT_TRIALS).map((trial) => {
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

export function ScorecardsSection(model: ScorecardsModel) {
  const { state, filters, actions } = model;
  const { rollups, shown, total, noun } = state.rows;
  return (
    <View style={styles.section}>
      <EvalsMatchCount
        shown={shown}
        total={total}
        noun={noun}
        filtered={filters.active}
        onClear={actions.clearFilters}
      />
      <LiveTrials rows={rollups} />
      <BenchArchive {...model} />
    </View>
  );
}
