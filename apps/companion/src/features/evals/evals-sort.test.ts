import assert from 'node:assert/strict';
import test from 'node:test';

import type { EvalDatasetSummary } from '@farmslot/protocol';

import { evalsListModel } from './evals-lists';

const dataset = (datasetId: string, updatedAt: string): EvalDatasetSummary => ({
  version: 1,
  kind: 'eval-dataset',
  datasetId,
  project: 'demo',
  label: datasetId,
  caseCount: 1,
  createdAt: updatedAt,
  updatedAt,
});

test('an evalSort link orders the lists as in Command Center', () => {
  const datasets = [dataset('old', '2026-01-01'), dataset('new', '2026-01-02')];
  const order = (query: string) =>
    evalsListModel(
      { list: 'datasets', runs: [], datasets, cases: [], trials: [] },
      { get: (field) => field.read(new URLSearchParams(query)) },
    ).rows.datasets.map(({ datasetId }) => datasetId);
  assert.deepEqual(order(''), ['new', 'old']);
  assert.deepEqual(order('evalSort=oldest'), ['old', 'new']);
});
