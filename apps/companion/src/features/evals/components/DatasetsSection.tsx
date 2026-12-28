import React from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  evalCaseSplit,
  type EvalDatasetCase,
  type EvalDatasetSummary,
  type EvalPackageSource,
  evalReviewRangeOf,
} from '@farmslot/protocol';

import { evalsStyles as styles } from '../styles/evals.styles';
import type { EvalsScreenModel } from '../use-evals-controller';

import { EvalButton } from './EvalButton';
import { EvalsMatchCount } from './EvalsFilterStatus';

const caseCount = (count: number) => `${count} case${count === 1 ? '' : 's'}`;

export function evalSourceRef(source: EvalPackageSource): string {
  switch (source.kind) {
    case 'merged-pr':
      return `${source.repo}#${source.prNumber}`;
    case 'prior-run':
      return `Run ${source.runId.slice(0, 8)}`;
    case 'git-ref':
      return [source.repository, source.ref].filter(Boolean).join(' · ');
    case 'package':
      return source.packageId;
  }
}

/** Read-only: tags are edited in Command Center, and filtered with the chips above the list. */
function Tags({ tags = [] }: { tags?: readonly string[] }) {
  if (!tags.length) return null;
  return (
    <View testID="evals-tags" style={styles.tags}>
      {tags.map((tag) => (
        <Text key={tag} style={styles.tag}>
          #{tag}
        </Text>
      ))}
    </View>
  );
}

function DatasetCard({
  dataset,
  actions,
}: {
  dataset: EvalDatasetSummary;
  actions: EvalsScreenModel['actions'];
}) {
  return (
    <View testID={`evals-dataset-${dataset.datasetId}`} style={styles.card}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Open dataset ${dataset.label}`}
        onPress={() => actions.openDataset(dataset.datasetId)}
      >
        <Text style={styles.heading}>{dataset.label}</Text>
        <Text style={styles.body}>
          {dataset.project} · {caseCount(dataset.caseCount)}
        </Text>
        {dataset.description ? (
          <Text style={styles.body} numberOfLines={3}>
            {dataset.description}
          </Text>
        ) : null}
        <Tags tags={dataset.tags} />
      </Pressable>
      <EvalButton
        label="Launch dataset"
        testID={`evals-launch-${dataset.datasetId}`}
        disabled={dataset.caseCount === 0}
        onPress={() => actions.openLaunch(dataset.datasetId)}
      />
    </View>
  );
}

/** `1a2b3c4..5d6e7f8`, the pinned change of a review case; empty for any other. */
export function evalReviewRangeText(entry: EvalDatasetCase): string {
  const { baseCommit, headCommit } = evalReviewRangeOf(entry);
  return baseCommit && headCommit ? `${baseCommit.slice(0, 7)}..${headCommit.slice(0, 7)}` : '';
}

export function CaseCard({ entry }: { entry: EvalDatasetCase }) {
  const range = evalReviewRangeText(entry);
  const split = evalCaseSplit(entry);
  return (
    <View testID="evals-case" style={styles.card}>
      <Text style={styles.title}>{entry.label || entry.caseId}</Text>
      <View style={styles.row}>
        <Text style={styles.pill}>{entry.taskProfile}</Text>
        {split ? <Text style={styles.pill}>{split}</Text> : null}
        <Text style={styles.body}>{evalSourceRef(entry.source)}</Text>
        {range ? <Text style={styles.body}>{range}</Text> : null}
      </View>
      <Tags tags={entry.tags} />
      {entry.problemStatement ? (
        <Text style={styles.body} numberOfLines={3}>
          {entry.problemStatement}
        </Text>
      ) : null}
    </View>
  );
}

function DatasetDetail({ state, filters, actions }: EvalsScreenModel) {
  const { data, error } = state.detail;
  return (
    <View style={styles.section}>
      <Pressable
        testID="evals-all-datasets"
        accessibilityRole="button"
        hitSlop={12}
        onPress={() => actions.openDataset('')}
      >
        <Text style={styles.link}>All datasets</Text>
      </Pressable>
      {data ? (
        <>
          <View>
            <Text style={styles.heading}>{data.dataset.label}</Text>
            <Text style={styles.body}>
              {data.dataset.project} · {caseCount(data.cases.length)}
            </Text>
            <Tags tags={data.dataset.tags} />
          </View>
          <EvalButton
            primary
            label="Launch dataset"
            testID="evals-launch-open"
            disabled={!data.cases.length}
            onPress={() => actions.openLaunch(data.dataset.datasetId)}
          />
          <EvalsMatchCount
            shown={state.rows.cases.length}
            total={data.cases.length}
            noun="cases"
            filtered={filters.active}
            onClear={actions.clearFilters}
          />
          {state.rows.cases.map((entry) => (
            <CaseCard key={entry.caseId} entry={entry} />
          ))}
        </>
      ) : (
        <Text style={error ? styles.error : styles.body}>
          {error ? error.message : 'Reading dataset…'}
        </Text>
      )}
    </View>
  );
}

export function DatasetsSection(model: EvalsScreenModel) {
  const { state, filters, actions } = model;
  if (state.datasetId) return <DatasetDetail {...model} />;
  const { data, error } = state.list;
  if (!data)
    return (
      <Text style={error ? styles.error : styles.body}>
        {error ? error.message : 'Reading datasets…'}
      </Text>
    );
  if (!data.datasets.length)
    return (
      <Text testID="evals-datasets-empty" style={styles.body}>
        No saved datasets. Create one in Command Center under Evals, Datasets.
      </Text>
    );
  return (
    <View testID="evals-datasets" style={styles.section}>
      <EvalsMatchCount
        shown={state.rows.datasets.length}
        total={data.datasets.length}
        noun="datasets"
        filtered={filters.active}
        onClear={actions.clearFilters}
      />
      {state.rows.datasets.map((dataset) => (
        <DatasetCard key={dataset.datasetId} dataset={dataset} actions={actions} />
      ))}
    </View>
  );
}
