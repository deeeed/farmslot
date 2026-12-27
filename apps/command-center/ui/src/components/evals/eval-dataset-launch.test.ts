import assert from 'node:assert/strict';
import test from 'node:test';

import type { EvalCaseCoverage, EvalDatasetCase, SlotStatus } from '@farmslot/protocol';

import { candidateLabel, defaultRows } from './eval-cockpit-model.js';
import {
  datasetSelectedCases,
  evalLaunchProblems,
  pickedDatasetCases,
} from './eval-dataset-launch.js';
import { evalCoverageView, evalSlotReadiness } from './eval-launch-readiness.js';

const stored = (caseId: string, prNumber: number): EvalDatasetCase => ({
  version: 1,
  kind: 'eval-case',
  caseId,
  project: 'demo',
  taskProfile: 'fix-bug',
  label: `Case ${prNumber}`,
  source: { kind: 'merged-pr', repo: 'example/shop', prNumber },
  problemStatement: 'The total is stale',
  objectiveHash: `objective-${prNumber}`,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  candidateStrategies: [],
});
const data = {
  dataset: {
    version: 1 as const,
    kind: 'eval-dataset' as const,
    datasetId: 'dataset-1',
    project: 'demo',
    label: 'Checkout',
    items: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  cases: [stored('case-1', 1), stored('case-2', 2)],
};

test('a dataset pick keeps its cases, and every case picked is no pick at all', () => {
  const all = datasetSelectedCases(data, null);
  assert.deepEqual(
    all.map((item) => item.datasetItemId),
    ['case-1', 'case-2'],
  );
  assert.equal(pickedDatasetCases(data, all), null);
  const one = datasetSelectedCases(data, ['case-2']);
  assert.deepEqual(pickedDatasetCases(data, one), ['case-2']);
  assert.deepEqual(pickedDatasetCases(data, []), []);
});

test('a launch needs cases, arms and arms that differ in more than their name', () => {
  const cases = datasetSelectedCases(data, null);
  const [arm] = defaultRows();
  const enabled = { ...arm, enabled: true };
  assert.deepEqual(evalLaunchProblems(cases, [enabled]), []);
  assert.equal(evalLaunchProblems([], []).length, 2);
  const renamed = { ...enabled, id: 'other', label: 'Same thing' };
  assert.match(evalLaunchProblems(cases, [enabled, renamed])[0], /identical/);
  const libraries = { ...renamed, label: '', recipeLibraries: 'core, social-ai' };
  assert.deepEqual(evalLaunchProblems(cases, [enabled, libraries]), []);
  assert.match(candidateLabel(libraries, cases[0], []), /core \+ social-ai$/);
});

test('coverage names the hosts that have the build, and says when none do', () => {
  const coverage = (status: EvalCaseCoverage['status'], hosts: EvalCaseCoverage['hosts']) =>
    evalCoverageView({ id: 'a', baseSha: 'a', status, hosts });
  const host = { machine: 'mac-1', platform: 'ios' as const, status: 'covered' as const };
  assert.equal(coverage('covered', [host, host]).label, 'Build ready on mac-1');
  assert.equal(coverage('missing-native-build', []).label, 'Native build missing');
});

test('slot readiness counts only the free slots of the project', () => {
  const slot = (project: string, dispatchable: boolean) =>
    ({ project, dispatchable }) as SlotStatus;
  assert.deepEqual(
    evalSlotReadiness([slot('demo', true), slot('demo', false), slot('other', true)], 'demo'),
    { free: 1, total: 2 },
  );
});
