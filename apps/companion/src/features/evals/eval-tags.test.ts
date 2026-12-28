/** Tag pills and the shared tag filter over DOM stand-ins; it does not prove native layout. */
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  createViewStateContext,
  type EvalDatasetCase,
  type EvalDatasetSummary,
} from '@farmslot/protocol';

import { evalsListModel } from './evals-lists';

const primitive = (tag: string) =>
  function Primitive({ children, testID }: { children?: React.ReactNode; testID?: string }) {
    return React.createElement(tag, { 'data-testid': testID }, children);
  };
mock.module('react-native', {
  namedExports: {
    View: primitive('div'),
    Text: primitive('span'),
    Pressable: primitive('button'),
    StyleSheet: { create: (sheet: unknown) => sheet, hairlineWidth: 1 },
    Platform: { OS: 'ios', select: (choices: Record<string, unknown>) => choices.ios },
  },
});
mock.module('@expo/vector-icons', { namedExports: { Ionicons: () => null } });

const stamps = { createdAt: '2026-01-01', updatedAt: '2026-01-01', project: 'demo' };
const dataset = (datasetId: string, tags?: string[]): EvalDatasetSummary => ({
  ...stamps,
  version: 1,
  kind: 'eval-dataset',
  datasetId,
  label: datasetId,
  caseCount: 1,
  ...(tags ? { tags } : {}),
});
const entry = (caseId: string, tags?: string[]): EvalDatasetCase => ({
  ...stamps,
  version: 1,
  kind: 'eval-case',
  caseId,
  taskProfile: 'dev',
  source: { kind: 'merged-pr', repo: 'example/shop', prNumber: 1 },
  objectiveHash: 'digest',
  candidateStrategies: [],
  ...(tags ? { tags } : {}),
});
const datasets = [dataset('checkout', ['cart', 'wave-1']), dataset('search')];
const cases = [entry('total', ['flaky']), entry('receipt')];

function listModel(list: 'datasets' | 'cases', query = '') {
  const view = createViewStateContext({
    read: () => new URLSearchParams(query),
    write: () => undefined,
    subscribe: () => () => undefined,
  });
  return evalsListModel({ list, runs: [], datasets, cases, trials: [] }, view);
}

test('an evalTag link filters datasets and cases as in Command Center', () => {
  const chips = (list: 'datasets' | 'cases') =>
    listModel(list).filters.groups.map(({ label, options }) => [
      label,
      options.map((option) => option.label),
    ]);
  assert.deepEqual(chips('datasets'), [['Tag', ['#cart', '#wave-1']]]);
  assert.deepEqual(chips('cases'), [['Tag', ['#flaky']]]);
  const found = listModel('datasets', 'evalTag=cart');
  assert.deepEqual(
    found.rows.datasets.map(({ datasetId }) => datasetId),
    ['checkout'],
  );
  assert.equal(found.filters.active, true);
  assert.deepEqual(
    listModel('cases', 'evalTag=flaky').rows.cases.map(({ caseId }) => caseId),
    ['total'],
  );
});

test('a case shows its tags, and one without any shows no empty row', async () => {
  const { CaseCard } = await import('./components/DatasetsSection');
  const render = (value: EvalDatasetCase) =>
    renderToStaticMarkup(React.createElement(CaseCard, { entry: value }));
  assert.match(render(cases[0]!), /evals-tags"><span>#flaky<\/span>/);
  assert.doesNotMatch(render(cases[1]!), /evals-tags/);
});
