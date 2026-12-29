import assert from 'node:assert/strict';
import test from 'node:test';

import type { EvalCaseCoverage, EvalDatasetCase, SlotStatus } from '@farmslot/protocol';

import {
  axesForCandidateRow,
  candidateLabel,
  candidateTemplateChoices,
  defaultRows,
} from './eval-candidate-model.js';
import { launchCaseForSelected, sanitizeSelectedCases } from './eval-cockpit-model.js';
import { linkedCases } from './eval-cockpit-url-sync.js';
import {
  armIdentity,
  datasetSelectedCases,
  evalLaunchProblems,
  pickedDatasetCases,
  withStoredQaInputs,
} from './eval-dataset-launch.js';
import { evalCoverageView, evalSlotReadiness } from './eval-launch-readiness.js';
import { updateSelectedCase } from './eval-selected-case.js';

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
  assert.deepEqual(evalLaunchProblems(cases, [enabled], 0), []);
  assert.equal(evalLaunchProblems([], [], 0).length, 2);
  const renamed = { ...enabled, id: 'other', label: 'Same thing' };
  assert.match(evalLaunchProblems(cases, [enabled, renamed], 0)[0], /identical/);
  const libraries = { ...renamed, label: '', recipeLibraries: 'core, social-ai' };
  assert.deepEqual(evalLaunchProblems(cases, [enabled, libraries], 0), []);
  const respelled = { ...libraries, id: 'third', recipeLibraries: 'social-ai  core' };
  assert.match(evalLaunchProblems(cases, [libraries, respelled], 0)[0], /identical/);
  assert.deepEqual(evalLaunchProblems(cases, [enabled, { ...renamed, repeat: true }], 0), []);
  // A no-recipe baseline is another arm than the project's own set, whatever names were typed.
  const baseline = { ...libraries, noRecipes: true };
  assert.deepEqual(evalLaunchProblems(cases, [enabled, libraries, baseline], 0), []);
  assert.match(candidateLabel(baseline, cases[0], []), /No recipes$/);
  assert.equal(axesForCandidateRow(baseline).harness, undefined);
  // An own review label that says what two fix rounds already record is no difference.
  const labelled = {
    ...renamed,
    reviewMode: 'custom' as const,
    reviewName: 'worker-fix-rounds',
    reviewVersion: 'max-2',
  };
  assert.deepEqual(evalLaunchProblems(cases, [enabled, labelled], 0), []);
  assert.match(evalLaunchProblems(cases, [enabled, labelled], 2)[0], /identical/);
  assert.match(candidateLabel(libraries, cases[0], []), /core \+ social-ai$/);
});

test('an edited proof copy reads its QA inputs back from the dataset, never from the link', () => {
  const [entry] = datasetSelectedCases(data, null);
  const qaInputs = { account: 'demo' };
  const acceptanceCriteria = ['The total is right'];
  const copy = updateSelectedCase(
    { ...entry, taskProfile: 'proof', proof: { acceptanceCriteria, qaProfileId: 'qa', qaInputs } },
    { label: 'Mine' },
  );
  assert.deepEqual(copy.proof?.qaInputs, qaInputs);
  const link: unknown = JSON.parse(JSON.stringify(linkedCases([copy])));
  assert.doesNotMatch(JSON.stringify(link), /"qaInputs"/);
  const [restored] = sanitizeSelectedCases(link);
  const [arm] = defaultRows();
  assert.match(evalLaunchProblems([restored], [arm], 0)[0], /QA inputs/);
  const proofData = { ...data, cases: [{ caseId: 'case-1', proof: { qa: { inputs: qaInputs } } }] };
  const [filled] = withStoredQaInputs([restored], proofData);
  assert.deepEqual(filled.proof?.qaInputs, qaInputs);
  assert.deepEqual(evalLaunchProblems([filled], [arm], 0), []);
  assert.match(
    evalLaunchProblems([filled], [{ ...arm, noRecipes: true }], 0)[0],
    /only output of a proof trial/,
  );
});

test('a review case keeps its commits through a basket edit and a link, and blocks without them', () => {
  const [baseCommit, headCommit] = ['a'.repeat(40), 'b'.repeat(40)];
  const entry = {
    ...stored('review-1', 3),
    taskProfile: 'review' as const,
    baseCommit,
    headCommit,
  };
  const [item] = datasetSelectedCases({ ...data, cases: [entry] }, null);
  const [arm] = defaultRows();
  assert.deepEqual(evalLaunchProblems([item], [arm], 0), []);
  const copy = updateSelectedCase(item, { label: 'Mine' });
  const [restored] = sanitizeSelectedCases(JSON.parse(JSON.stringify(linkedCases([copy]))));
  const launch = launchCaseForSelected(restored);
  assert.deepEqual([launch.baseCommit, launch.headCommit], [baseCommit, headCommit]);
  const other = updateSelectedCase(copy, { baseCommit: 'c'.repeat(40) });
  assert.notEqual(other.datasetItemId, copy.datasetItemId, 'another range is another review');
  for (const patch of [{ baseCommit: '' }, { headCommit: 'main' }])
    assert.match(
      evalLaunchProblems([updateSelectedCase(copy, patch)], [arm], 0)[0],
      /needs (base|head)Commit/,
    );
  assert.match(
    evalLaunchProblems([item], [{ ...arm, recipeLibraries: 'core' }], 0)[0],
    /not available with review cases/,
  );
  // A reviewer runs no recipe either way, so the baseline is the same arm.
  const baseline = { ...arm, id: 'baseline', noRecipes: true };
  assert.match(evalLaunchProblems([item], [arm, baseline], 0)[0], /identical/);
  assert.equal(launchCaseForSelected({ ...item, taskProfile: 'dev' }).baseCommit, undefined);
  assert.match(
    evalLaunchProblems([item], [{ ...arm, promptHash: 'abc' }], 0)[0],
    /instructions from a checklist/,
  );
  const strict = [{ ...arm, promptName: 'strict-security' }];
  assert.match(evalLaunchProblems([item], strict, 0)[0], /instructions from a checklist/);
  const unnamed = [{ ...arm, templatePath: 'templates/worker/review-pr-strict' }];
  assert.match(evalLaunchProblems([item], unnamed, 0)[0], /ending in \.md/);
  // The gateway fills a pinned ref's commits from the range, so an old pair is never sent.
  const ref = { kind: 'git-ref' as const, ref: 'main', repository: 'example/shop' };
  const pinned = { ...item, source: { ...ref, baseSha: baseCommit, headSha: headCommit } };
  const moved = updateSelectedCase(pinned, { headCommit: 'd'.repeat(40) });
  assert.deepEqual(launchCaseForSelected(moved).source, ref);
});

test('review arms pick among the review checklists of the project', () => {
  const option = (flowType: 'dev' | 'review-pr') => ({
    flowType,
    fileName: `${flowType}-strict.md`,
    label: 'Strict',
    variant: 'strict',
    isDefault: false,
  });
  const choices = candidateTemplateChoices('review', [option('dev'), option('review-pr')]);
  assert.deepEqual(
    choices.map((choice) => choice.path),
    ['', 'templates/worker/review-pr-strict.md'],
  );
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

test('an unjudged arm is never the judged one, whatever its review label', () => {
  const cases = datasetSelectedCases(data, null);
  const [arm] = defaultRows();
  for (const profile of ['fix-bug', 'dev', 'proof', 'review'] as const)
    for (const reviewMode of ['none', 'default', 'custom'] as const) {
      const row = { ...arm, reviewMode, reviewName: 'mine' };
      assert.notEqual(armIdentity(row, profile, 0), armIdentity(row, profile, 0, false));
    }
  assert.deepEqual(evalLaunchProblems(cases, [arm], 0, false), []);
  // A label alone no longer sets two arms apart once neither has a judge.
  const labelled = { ...arm, id: 'b', reviewMode: 'custom' as const, reviewName: 'mine' };
  assert.deepEqual(evalLaunchProblems(cases, [arm, labelled], 0), []);
  assert.match(evalLaunchProblems(cases, [arm, labelled], 0, false)[0], /identical/);
});
