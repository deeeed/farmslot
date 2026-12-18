import assert from 'node:assert/strict';
import test from 'node:test';

import {
  hasUnsettledRunExecution,
  isActiveListRun,
  isCompletionPrerequisiteFailure,
  isSettledCompletionFailure,
  refusedCompletionStep,
  type Run,
  type RunStep,
} from '../../src/contracts/runs.js';
import { runFamilyKey } from '../../src/runs/run-family-groups.js';
import {
  isFailedPrepareAttempt,
  mergeRunsById,
  partitionSupersededPrepareRuns,
  selectRunList,
  shouldBypassSupersededPrepareCollapse,
  slotMachineMap,
  type SupersededPreparePartition,
} from '../../src/runs/run-list-view.js';

function makeRun(id: string, overrides: Partial<Run> = {}): Run {
  return {
    id,
    familyId: 'family-1',
    lane: 'production',
    flowType: 'fix-bug',
    status: 'monitoring',
    project: 'demo',
    ticketOrPr: id,
    slotId: null,
    branch: null,
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: {
      nudgeCount: 0,
      model: null,
      runner: null,
      runnerSessionId: null,
      runnerSessionPath: null,
    },
    createdAt: '2026-06-23T10:00:00.000Z',
    updatedAt: '2026-06-23T10:00:00.000Z',
    ...overrides,
  };
}

const refusedCompletion: RunStep[] = [
  { name: 'complete', status: 'failed', outputs: { gatePrerequisiteRefusal: {} } },
];

const ids = (runs: readonly Run[]) => runs.map((run) => run.id);

test('only a failed completion prerequisite retains ownership; replay and close release that fence', () => {
  assert.equal(
    isCompletionPrerequisiteFailure({ status: 'failed', steps: refusedCompletion }),
    true,
  );
  for (const status of ['done', 'cancelled', 'completing'] as const)
    assert.equal(isCompletionPrerequisiteFailure({ status, steps: refusedCompletion }), false);
  assert.equal(
    isCompletionPrerequisiteFailure({
      status: 'failed',
      steps: [{ name: 'monitor', status: 'failed' }],
    }),
    false,
  );
  assert.equal(
    isCompletionPrerequisiteFailure({
      status: 'failed',
      steps: [{ name: 'complete', status: 'failed' }],
    }),
    false,
  );
});

test('a failed run without retained resources stays active until archived', () => {
  const failed = makeRun('failed', { status: 'failed' });
  assert.equal(failed.slotId, null);
  assert.deepEqual(failed.steps, []);
  assert.equal(isActiveListRun(failed), true);
  assert.equal(hasUnsettledRunExecution(failed), false);
  assert.deepEqual(ids(selectRunList([failed], { scope: 'active' })), ['failed']);
  assert.equal(isActiveListRun({ ...failed, archivedAt: '2026-10-21T00:00:00Z' }), false);
});

test('active runs are nonterminal runs plus unarchived failed runs', () => {
  for (const status of ['created', 'monitoring', 'review-failed', 'paused', 'blocked'] as const)
    assert.equal(isActiveListRun({ status }), true, status);
  for (const status of ['done', 'cancelled'] as const)
    assert.equal(isActiveListRun({ status }), false, status);
  assert.equal(isActiveListRun({ status: 'failed', steps: refusedCompletion }), true);
});

test('a refused completion is settled once its workspace is discarded or the run is archived', () => {
  const discarded: RunStep[] = [
    {
      name: 'complete',
      status: 'failed',
      outputs: { gatePrerequisiteRefusal: {}, gatePrerequisiteDiscardedAt: '2026-10-18T00:00:00Z' },
    },
  ];
  assert.equal(isSettledCompletionFailure({ status: 'failed', steps: refusedCompletion }), false);
  assert.equal(isSettledCompletionFailure({ status: 'failed', steps: discarded }), true);
  assert.equal(
    isSettledCompletionFailure({
      status: 'failed',
      steps: refusedCompletion,
      archivedAt: '2026-10-18T00:00:00Z',
    }),
    true,
  );
  assert.equal(isActiveListRun({ status: 'failed', steps: discarded }), true);
  assert.equal(hasUnsettledRunExecution({ status: 'failed', steps: refusedCompletion }), true);
  assert.equal(hasUnsettledRunExecution({ status: 'failed', steps: discarded }), false);
  assert.equal(
    isActiveListRun({
      status: 'failed',
      steps: refusedCompletion,
      archivedAt: '2026-10-18T00:00:00Z',
    }),
    false,
  );
  // An archived nonterminal record is not a refused completion; its status still decides.
  assert.equal(isActiveListRun({ status: 'blocked', archivedAt: '2026-10-18T00:00:00Z' }), true);
});

test('only a discard stamp on the refused step settles the run', () => {
  const stampedElsewhere: RunStep[] = [
    { name: 'monitor', status: 'done', outputs: { gatePrerequisiteDiscardedAt: '2026-10-18' } },
    ...refusedCompletion,
  ];
  assert.equal(
    refusedCompletionStep({ status: 'failed', steps: stampedElsewhere }),
    stampedElsewhere[1],
  );
  assert.equal(isSettledCompletionFailure({ status: 'failed', steps: stampedElsewhere }), false);
  assert.equal(isActiveListRun({ status: 'failed', steps: stampedElsewhere }), true);
  assert.equal(refusedCompletionStep({ status: 'done', steps: refusedCompletion }), undefined);
});

test('selectRunList scopes keep input order', () => {
  const runs = [
    makeRun('blocked', { status: 'blocked' }),
    makeRun('held', { status: 'failed', steps: refusedCompletion }),
    makeRun('failed', { status: 'failed' }),
    makeRun('done', { status: 'done' }),
  ];

  assert.deepEqual(ids(selectRunList(runs, { scope: 'active' })), ['blocked', 'held', 'failed']);
  assert.deepEqual(ids(selectRunList(runs, { scope: 'history' })), ['held', 'failed', 'done']);
  assert.deepEqual(ids(selectRunList(runs, { scope: 'all' })), [
    'blocked',
    'held',
    'failed',
    'done',
  ]);
});

test('selectRunList machine filter reads the fleet slot machine, then the slot id prefix', () => {
  const runs = [
    makeRun('demo', { slotId: 'demo-work-1' }),
    makeRun('local', { slotId: 'runner-local-mobile-6' }),
    makeRun('other', { slotId: 'runner-a-mm-2' }),
    makeRun('found', {
      steps: [
        { name: 'find-slot', status: 'done', outputs: { selectedSlot: 'runner-local-ff-4' } },
      ],
    }),
    makeRun('unslotted'),
  ];
  const slotMachines = slotMachineMap([{ slot: 'demo-work-1', machine: 'farmslot-demo' }]);

  assert.deepEqual(
    ids(selectRunList(runs, { scope: 'all', machines: ['farmslot-demo'], slotMachines })),
    ['demo'],
  );
  assert.deepEqual(
    ids(selectRunList(runs, { scope: 'all', machines: ['runner-local'], slotMachines })),
    ['local', 'found'],
  );
});

test('selectRunList applies project, status, flow, lane, tag and search filters together', () => {
  const match = makeRun('match', {
    project: 'farm-a',
    status: 'failed',
    flowType: 'review-pr',
    lane: 'comparison',
    tags: ['Nightly'],
    summary: 'Needs operator review',
  });
  const runs = [
    match,
    makeRun('project', { ...match, id: 'project', project: 'farm-b' }),
    makeRun('status', { ...match, id: 'status', status: 'done' }),
    makeRun('flow', { ...match, id: 'flow', flowType: 'dev' }),
    makeRun('lane', { ...match, id: 'lane', lane: 'production' }),
    makeRun('tag', { ...match, id: 'tag', tags: [] }),
    makeRun('search', { ...match, id: 'search', summary: 'Other' }),
  ];

  assert.deepEqual(
    ids(
      selectRunList(runs, {
        scope: 'all',
        projects: ['farm-a'],
        status: 'failed',
        flow: 'review-pr',
        lane: 'comparison',
        tag: '#nightly',
        search: ' OPERATOR ',
      }),
    ),
    ['match'],
  );
});

test('selectRunList search reads ref, summary, tags, slot and disposition', () => {
  const runs = [
    makeRun('ref', { ticketOrPr: 'TAT-4138' }),
    makeRun('slot', { slotId: 'macwork-mm-4' }),
    makeRun('tag', { tags: ['perps'] }),
    makeRun('disposition', {
      metrics: { ...makeRun('x').metrics, disposition: 'not_reproducible' },
    }),
  ];

  for (const [search, expected] of [
    ['tat-4138', 'ref'],
    ['mm-4', 'slot'],
    ['perp', 'tag'],
    ['not reproducible', 'disposition'],
  ] as const)
    assert.deepEqual(ids(selectRunList(runs, { scope: 'all', search })), [expected], search);
});

test('mergeRunsById keeps newest-first order and replaces overlapping ids', () => {
  const existing = [
    makeRun('a', { createdAt: '2026-06-23T10:00:00.000Z' }),
    makeRun('b', { createdAt: '2026-06-22T10:00:00.000Z' }),
  ];
  const incoming = [
    makeRun('b', { createdAt: '2026-06-22T10:00:00.000Z', summary: 'updated' }),
    makeRun('c', { createdAt: '2026-06-21T10:00:00.000Z' }),
  ];
  const merged = mergeRunsById(existing, incoming);

  assert.deepEqual(ids(merged), ['a', 'b', 'c']);
  assert.equal(merged.find((run) => run.id === 'b')?.summary, 'updated');
});

test('selectRunList lane product hides eval runs and keeps every other lane', () => {
  const runs = [
    makeRun('production'),
    makeRun('validation', { lane: 'validation' }),
    makeRun('eval', { lane: 'comparison', variant: 'glm-c3b' }),
  ];
  assert.deepEqual(
    selectRunList(runs, { scope: 'all', lane: 'product' }).map((run) => run.id),
    ['production', 'validation'],
  );
  assert.deepEqual(
    selectRunList(runs, { scope: 'all', lane: 'comparison' }).map((run) => run.id),
    ['eval'],
  );
});

test('isFailedPrepareAttempt matches only unarchived settled prepare-only failures without pending decisions', () => {
  const prepareFailed: RunStep[] = [
    { name: 'find-slot', status: 'done' },
    { name: 'prepare', status: 'failed', startedAt: '2026-06-23T10:00:00.000Z' },
    { name: 'dispatch', status: 'pending' },
    { name: 'monitor', status: 'skipped' },
  ];

  assert.equal(
    isFailedPrepareAttempt(makeRun('prep-fail', { status: 'failed', steps: prepareFailed })),
    true,
  );
  assert.equal(
    isFailedPrepareAttempt(
      makeRun('prep-fail-resolved-decision', {
        status: 'failed',
        steps: prepareFailed,
        decisions: [
          {
            id: 'd1',
            type: 'retrospective',
            title: 'Retro',
            description: 'Done',
            actions: [],
            createdAt: '2026-06-23T10:01:00.000Z',
            resolvedAt: '2026-06-23T10:02:00.000Z',
          },
        ],
      }),
    ),
    true,
  );
  assert.equal(
    isFailedPrepareAttempt(
      makeRun('archived', {
        status: 'failed',
        archivedAt: '2026-06-23T10:05:00.000Z',
        steps: prepareFailed,
      }),
    ),
    false,
  );
  assert.equal(
    isFailedPrepareAttempt(
      makeRun('unresolved-decision', {
        status: 'failed',
        steps: prepareFailed,
        decisions: [
          {
            id: 'd2',
            type: 'retrospective',
            title: 'Retro',
            description: 'Open',
            actions: [],
            createdAt: '2026-06-23T10:01:00.000Z',
          },
        ],
      }),
    ),
    false,
  );
  assert.equal(
    isFailedPrepareAttempt(
      makeRun('post-prepare-started', {
        status: 'failed',
        steps: [
          { name: 'prepare', status: 'failed' },
          { name: 'dispatch', status: 'pending', startedAt: '2026-06-23T10:02:00.000Z' },
        ],
      }),
    ),
    false,
  );
  assert.equal(
    isFailedPrepareAttempt(
      makeRun('post-prepare-ran', {
        status: 'failed',
        steps: [
          { name: 'prepare', status: 'failed' },
          { name: 'dispatch', status: 'failed' },
        ],
      }),
    ),
    false,
  );
  assert.equal(
    isFailedPrepareAttempt(
      makeRun('unsettled-completion', {
        status: 'failed',
        steps: [{ name: 'prepare', status: 'failed' }, ...refusedCompletion],
      }),
    ),
    false,
  );
  assert.equal(
    isFailedPrepareAttempt(makeRun('not-failed', { status: 'monitoring', steps: prepareFailed })),
    false,
  );
});

test('partitionSupersededPrepareRuns collapses older prepare failures under newer passing siblings in O(N)', () => {
  const prepFailSteps: RunStep[] = [
    { name: 'prepare', status: 'failed' },
    { name: 'dispatch', status: 'pending' },
  ];
  const prepDoneSteps: RunStep[] = [
    { name: 'prepare', status: 'done' },
    { name: 'dispatch', status: 'done' },
  ];

  const oldPrepFail1 = makeRun('fail-1', {
    familyId: 'fam-1',
    status: 'failed',
    steps: prepFailSteps,
    createdAt: '2026-06-23T10:00:00.000Z',
  });
  const oldPrepFail2 = makeRun('fail-2', {
    familyId: 'fam-1',
    status: 'failed',
    steps: prepFailSteps,
    createdAt: '2026-06-23T10:05:00.000Z',
  });
  const passingSibling = makeRun('pass-1', {
    familyId: 'fam-1',
    status: 'monitoring',
    steps: prepDoneSteps,
    createdAt: '2026-06-23T10:10:00.000Z',
  });
  const newerPrepFail = makeRun('fail-newer', {
    familyId: 'fam-1',
    status: 'failed',
    steps: prepFailSteps,
    createdAt: '2026-06-23T10:15:00.000Z',
  });
  const standalonePrepFail = makeRun('standalone-fail', {
    familyId: 'fam-solo',
    status: 'failed',
    steps: prepFailSteps,
    createdAt: '2026-06-23T10:00:00.000Z',
  });
  const otherProjectFail = makeRun('other-proj-fail', {
    project: 'other-project',
    familyId: 'fam-1',
    status: 'failed',
    steps: prepFailSteps,
    createdAt: '2026-06-23T10:00:00.000Z',
  });
  const doneWithoutPrepStep = makeRun('done-fam-2', {
    familyId: 'fam-2',
    status: 'done',
    steps: [],
    createdAt: '2026-06-23T10:20:00.000Z',
  });
  const failSupersededByDone = makeRun('fail-fam-2', {
    familyId: 'fam-2',
    status: 'failed',
    steps: prepFailSteps,
    createdAt: '2026-06-23T10:00:00.000Z',
  });

  const allRuns = [
    newerPrepFail,
    passingSibling,
    oldPrepFail2,
    oldPrepFail1,
    standalonePrepFail,
    otherProjectFail,
    doneWithoutPrepStep,
    failSupersededByDone,
  ];
  const partition: SupersededPreparePartition<Run> = partitionSupersededPrepareRuns(allRuns);

  assert.deepEqual(ids(partition.visible), [
    'fail-newer',
    'pass-1',
    'standalone-fail',
    'other-proj-fail',
    'done-fam-2',
  ]);
  assert.deepEqual(ids(partition.collapsedByFamily.get('demo::fam-1') ?? []), ['fail-2', 'fail-1']);
  assert.deepEqual(ids(partition.collapsedByFamily.get('demo::fam-2') ?? []), ['fail-fam-2']);
  assert.equal(partition.collapsedByFamily.has('other-project::fam-1'), false);

  // Active-only slice still collapses when the newer passing sibling is only in allRuns (e.g. done).
  const activeOnly = selectRunList([doneWithoutPrepStep, failSupersededByDone], {
    scope: 'active',
  });
  assert.deepEqual(ids(activeOnly), ['fail-fam-2'], 'isActiveListRun stays unchanged');
  const activePartition = partitionSupersededPrepareRuns(activeOnly, [
    doneWithoutPrepStep,
    failSupersededByDone,
  ]);
  assert.deepEqual(ids(activePartition.visible), []);
  assert.deepEqual(ids(activePartition.collapsedByFamily.get('demo::fam-2') ?? []), ['fail-fam-2']);
});

test('runFamilyKey and shouldBypassSupersededPrepareCollapse share one canonical contract', () => {
  assert.equal(runFamilyKey({ project: 'demo', familyId: 'fam-1', id: 'r1' }), 'demo::fam-1');
  assert.equal(runFamilyKey({ project: 'demo', familyId: '', id: 'r1' }), 'demo::r1');
  assert.equal(shouldBypassSupersededPrepareCollapse({}), false);
  assert.equal(shouldBypassSupersededPrepareCollapse({ status: 'all', search: '   ' }), false);
  assert.equal(shouldBypassSupersededPrepareCollapse({ status: 'failed' }), true);
  assert.equal(shouldBypassSupersededPrepareCollapse({ manageMode: true }), true);
  assert.equal(shouldBypassSupersededPrepareCollapse({ search: 'timeout' }), true);
  assert.equal(shouldBypassSupersededPrepareCollapse({ includeSupersededPrepare: true }), true);
});
