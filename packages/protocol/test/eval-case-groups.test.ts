import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createViewStateContext,
  EVAL_LIVE_VIEW,
  evalGroupIsOpen,
  evalLiveGroups,
  evalRelaunches,
  evalSetupChanges,
  type Run,
  type RunListRow,
  runListRow,
  runListSummaryRow,
  setAllEvalGroups,
  setEvalGrouping,
  setEvalGroupOpen,
} from '../src/index.js';
import { validViewRoute } from '../src/surfaces/view-links.js';

interface Seed {
  id: string;
  day: number;
  family?: string;
  caseId?: string;
  pr?: number;
  asked?: string;
  status?: Run['status'];
  metrics?: Partial<Run['metrics']>;
  libraries?: string[];
  pinned?: { name: string; head: string | null; sourceFingerprint: string }[];
  run?: Partial<Run>;
}

/** A trial as the gateway lists it, from its full record. */
function trial(seed: Seed): RunListRow {
  const libraries = seed.libraries ?? [];
  const run = {
    id: seed.id,
    project: 'demo',
    familyId: seed.family ?? seed.id,
    ticketOrPr: 'EVAL-1',
    flowType: 'fix-bug',
    completionPolicy: 'artifact-only',
    status: seed.status ?? 'done',
    createdAt: `2026-12-0${seed.day}T00:00:00.000Z`,
    updatedAt: `2026-12-0${seed.day}T00:00:00.000Z`,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, runner: 'codex', model: 'gpt-6', ...seed.metrics },
    engineState: {
      evalExperiment: {
        experimentId: 'experiment',
        experimentKey: 'key',
        experimentManifestPath: '/private/host/experiment.json',
        packagePath: '/private/host/package.json',
        candidateStrategyFingerprint: 'f',
        trialId: seed.id,
        ...(seed.pinned
          ? {
              recipeLibraries: {
                requested: libraries,
                resolved: [],
                harnessLibraries: libraries.join(','),
                pinned: seed.pinned,
              },
            }
          : {}),
        display: {
          caseId: seed.caseId ?? 'cart-total',
          caseLabel: 'example/shop#1',
          sourceKind: 'merged-pr',
          sourceRepo: 'example/shop',
          sourcePrNumber: seed.pr ?? 1,
          sourceTitle: 'fix: cart total',
          armLibraries: libraries,
          blind: true,
          taskSummary: seed.asked ?? '',
        },
      },
    },
    slotId: null,
    ...seed.run,
  } as Run;
  return runListSummaryRow(run);
}

const runs = [
  trial({ id: 'a1', family: 'wave-1', day: 1 }),
  trial({ id: 'b1', family: 'wave-1b', day: 2, caseId: 'refund', pr: 2 }),
  trial({ id: 'a2', family: 'wave-2', day: 3, metrics: { model: 'gpt-6.3' } }),
  trial({ id: 'a3', family: 'wave-3', day: 4, status: 'running', metrics: { model: 'gpt-6.3' } }),
];

test('trials of one case stand together across batches, in date order, an active case first', () => {
  const ids = (by: 'case' | 'batch', sort?: 'oldest') =>
    evalLiveGroups(runs, by, sort).map((group) => group.runs.map(({ id }) => id));
  assert.deepEqual(ids('case'), [['a3', 'a2', 'a1'], ['b1']]);
  assert.deepEqual(ids('case', 'oldest'), [['a1', 'a2', 'a3'], ['b1']]);
  assert.deepEqual(ids('batch'), [['a3'], ['a2'], ['b1'], ['a1']]);
  const [cart, refund] = evalLiveGroups(runs, 'case');
  assert.equal(cart.counts, '3 trials in 3 batches, 1 active');
  assert.equal(refund.counts, '1 trial, 0 active');
  assert.match(cart.label, /^example\/shop#1 · /);
  assert.notEqual(cart.id, refund.id);
});

test('a relaunch is compared with the run before it on the same case', () => {
  const relaunches = evalRelaunches([...runs].reverse());
  assert.deepEqual([...relaunches.keys()], ['a2', 'a3'], 'the first run of a case follows none');
  assert.deepEqual(relaunches.get('a2'), {
    priorRunId: 'a1',
    changes: [{ field: 'model', from: 'gpt-6', to: 'gpt-6.3' }],
  });
  assert.deepEqual(relaunches.get('a3'), { priorRunId: 'a2', changes: [] });
});

test('a trial saved to a dataset stays with its reruns, whatever id the case got there', () => {
  const saved = [
    trial({ id: 'first', day: 1, asked: 'Fix the total' }),
    trial({ id: 'again', day: 2, caseId: 'case-from-dataset', asked: 'Fix the total' }),
  ];
  const other = trial({ id: 'other', day: 3, caseId: 'case-two', asked: 'Fix the tax' });
  const labels = evalLiveGroups([...saved, other], 'case').map(({ label }) => label);
  assert.equal(labels.length, 2, 'one PR, two tasks');
  assert.match(labels[0], /Fix the tax$/);
  assert.match(labels[1], /Fix the total$/);
  assert.equal(evalLiveGroups(saved, 'case').length, 1);
  assert.equal(evalRelaunches(saved).get('again')?.priorRunId, 'first');
});

const sha = (digit: string) => digit.repeat(40);
const skills = (digit: string): Run['skillsSourceOverride'] => ({
  mode: 'ref',
  requestedRef: 'main',
  resolvedSha: sha(digit),
  dirty: false,
  digest: digit.repeat(64),
  resolvedPath: '/private/host/skills',
});
test('two edits of one Skills checkout are two setups', () => {
  const edited = (id: string, day: number, digit: string) =>
    trial({
      id,
      day,
      run: {
        skillsSourceOverride: {
          mode: 'local',
          resolvedSha: sha('1'),
          dirty: true,
          digest: digit.repeat(64),
          resolvedPath: '/private/host/skills',
        },
      },
    });
  assert.deepEqual(evalSetupChanges(edited('one', 1, 'a'), edited('two', 2, 'b')), [
    {
      field: 'skills',
      from: 'local@1111111 (edited aaaaaaa)',
      to: 'local@1111111 (edited bbbbbbb)',
    },
  ]);
});

test('full and summary rows both say what setup a trial ran with', () => {
  const run = {
    ...trial({ id: 'one', day: 1 }),
    skillsSourceOverride: skills('1'),
  } as Run;
  for (const row of [runListRow(run), runListSummaryRow(run)])
    assert.equal(row.engineState?.evalExperiment?.setup?.skills, 'main@1111111');
});

const pin = (name: string, head: string) => ({ name, head, sourceFingerprint: 'x' });

test('every setup field a row can record shows as a change, and an equal one does not', () => {
  const prior = trial({
    id: 'one',
    day: 1,
    libraries: ['core'],
    pinned: [pin('core', sha('a')), pin('mm-harness', 'mm-harness@1.4.0')],
    run: { effort: 'high', skillsSourceOverride: skills('1'), requestedHarnessProfile: 'pi-stock' },
  });
  const next = trial({
    id: 'two',
    day: 2,
    libraries: ['core'],
    pinned: [pin('core', sha('a')), pin('mm-harness', 'mm-harness@1.5.0')],
    run: {
      effort: 'xhigh',
      skillsSourceOverride: skills('2'),
      requestedHarnessProfile: 'pi-farmslot-v1',
    },
  });
  assert.deepEqual(evalSetupChanges(prior, next), [
    { field: 'effort', from: 'high', to: 'xhigh' },
    {
      field: 'recipes',
      from: 'mm-harness 1.4.0',
      to: 'mm-harness 1.5.0',
    },
    { field: 'skills', from: 'main@1111111', to: 'main@2222222' },
    { field: 'harness', from: 'pi-stock', to: 'pi-farmslot-v1' },
  ]);
  assert.deepEqual(evalSetupChanges(next, next), []);
  const arm = trial({
    id: 'three',
    day: 3,
    libraries: ['assets', 'core'],
    metrics: { runner: 'claude' },
  });
  const fields = evalSetupChanges(trial({ id: 'zero', day: 1, libraries: ['core'] }), arm);
  assert.deepEqual(
    fields.map(({ field, to }) => [field, to]),
    [
      ['runner', 'claude'],
      ['recipes', 'assets + core'],
    ],
  );
});

test('the setup a list row carries holds no host path', () => {
  const row = trial({ id: 'one', day: 1, run: { skillsSourceOverride: skills('1') } });
  assert.deepEqual(row.engineState?.evalExperiment?.setup, { skills: 'main@1111111' });
  assert.doesNotMatch(JSON.stringify(row), /private/);
});

test('a link keeps the grouping and the folded groups', () => {
  let params = new URLSearchParams('view=results&evalMode=live');
  const view = createViewStateContext({
    read: () => params,
    write: (next) => (params = next),
    subscribe: () => () => undefined,
  });
  assert.equal(view.get(EVAL_LIVE_VIEW.group), 'case');
  assert.equal(evalGroupIsOpen(view, 'x'), true);
  view.update((values) => setEvalGroupOpen(values, 'x', false));
  assert.equal(evalGroupIsOpen(view, 'x'), false);
  assert.equal(params.get('evalFlip'), 'x');
  view.update((values) => setAllEvalGroups(values, 'closed'));
  view.update((values) => setEvalGroupOpen(values, 'y', true));
  assert.deepEqual([evalGroupIsOpen(view, 'x'), evalGroupIsOpen(view, 'y')], [false, true]);
  assert.equal(validViewRoute(`#evals?${params}`), true);
  view.update((values) => setEvalGrouping(values, 'batch'));
  assert.equal(params.toString(), 'view=results&evalMode=live&evalGroup=batch');
});
