import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { type Run, type RunStep, slotMachineMap } from '@farmslot/protocol';

// Companion's Runs tab list, imported from its app so both lists run against the same runs.
import { selectCompanionRunList } from '../../../../../companion/src/lib/run-list-selection.js';

import { filterRunList } from './run-list-model.js';

const refusedCompletion: RunStep[] = [
  { name: 'complete', status: 'failed', outputs: { gatePrerequisiteRefusal: {} } },
];

function run(id: string, overrides: Partial<Run> = {}): Run {
  return {
    id,
    familyId: id,
    lane: 'production',
    flowType: 'fix-bug',
    status: 'monitoring',
    project: 'mobile-farm',
    ticketOrPr: `TAT-${id}`,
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
    createdAt: '2026-10-16T10:00:00.000Z',
    updatedAt: '2026-10-16T10:00:00.000Z',
    ...overrides,
  };
}

const runs = [
  run('blocked', { status: 'blocked', slotId: 'macwork-mm-1' }),
  run('held', { status: 'failed', slotId: 'macwork-mm-pixel6', steps: refusedCompletion }),
  run('failed', { status: 'failed', slotId: 'mini-mm-2' }),
  run('failed-without-resources', { status: 'failed' }),
  run('archived-failure', { status: 'failed', archivedAt: '2026-10-21T00:00:00Z' }),
  run('done', { status: 'done', slotId: 'macwork-mm-3' }),
  run('cancelled', { status: 'cancelled' }),
  run('created', { status: 'created', project: 'core-farm' }),
  run('review', { status: 'review-failed', flowType: 'review-pr', tags: ['nightly'] }),
  run('demo', { status: 'paused', slotId: 'demo-work-1', lane: 'validation', summary: 'Perps QA' }),
  run('found', {
    status: 'preparing',
    steps: [{ name: 'find-slot', status: 'done', outputs: { selectedSlot: 'mini-ff-4' } }],
  }),
];
const slotMachines = slotMachineMap([
  { slot: 'macwork-mm-1', machine: 'macwork' },
  { slot: 'demo-work-1', machine: 'farmslot-demo' },
]);

interface ListFilters {
  projects?: string[];
  machines?: string[];
  status?: Run['status'];
  flow?: Run['flowType'];
  lane?: Run['lane'];
  tag?: string;
  search?: string;
}

function commandCenter(
  scope: 'active' | 'failed' | 'all',
  filters: ListFilters,
  sourceRuns: readonly Run[] = runs,
): string[] {
  return filterRunList({
    familyFilter: '',
    familyRuns: null,
    tagFilter: filters.tag ?? '',
    tagRuns: null,
    runs: sourceRuns,
    globalFilters: { projects: filters.projects ?? [], machines: filters.machines ?? [] },
    slotMachines,
    tab: scope,
    statusFilter: filters.status ?? 'all',
    flowFilter: filters.flow ?? '',
    laneFilter: filters.lane ?? '',
    searchQuery: filters.search ?? '',
    sortBy: 'newest',
  })
    .map((item) => item.id)
    .sort();
}

function companion(
  scope: 'active' | 'failed' | 'all',
  filters: ListFilters,
  sourceRuns: readonly Run[] = runs,
): string[] {
  return selectCompanionRunList(sourceRuns, {
    scope,
    projects: filters.projects ?? [],
    machines: filters.machines ?? [],
    slotMachines,
    status: filters.status,
    flow: filters.flow ?? '',
    lane: filters.lane ?? '',
    tag: filters.tag ?? '',
    search: filters.search ?? '',
    sort: 'newest',
  })
    .map((item) => item.id)
    .sort();
}

test('Command Center and Companion list the same active runs', () => {
  assert.deepEqual(companion('active', {}), commandCenter('active', {}));
  assert.deepEqual(commandCenter('active', {}), ['blocked', 'created', 'demo', 'found', 'review']);
});

test('Command Center and Companion apply the same filters to the run list', () => {
  const cases: ListFilters[] = [
    { projects: ['core-farm'] },
    { machines: ['macwork'] },
    { machines: ['farmslot-demo'] },
    { machines: ['mini'] },
    { flow: 'review-pr' },
    { lane: 'validation' },
    { tag: 'Nightly' },
    { search: 'perps' },
    { search: 'mm-pixel6' },
    { projects: ['mobile-farm'], machines: ['macwork'] },
  ];
  for (const filters of cases) {
    for (const scope of ['active', 'failed', 'all'] as const) {
      assert.deepEqual(
        companion(scope, filters),
        commandCenter(scope, filters),
        `${scope} ${JSON.stringify(filters)}`,
      );
    }
  }
  assert.deepEqual(commandCenter('active', { machines: ['mini'] }), ['found']);
  assert.deepEqual(commandCenter('all', { machines: ['mini'] }), ['failed', 'found']);
});

test('Command Center and Companion share superseded failed-prepare collapsing and bypasses', () => {
  const scenarioRuns = [
    run('superseded-prep', {
      familyId: 'fam-shared',
      status: 'failed',
      summary: 'Transient prepare timeout',
      createdAt: '2026-10-16T10:00:00.000Z',
      steps: [
        { name: 'prepare', status: 'failed' },
        { name: 'dispatch', status: 'pending' },
      ],
    }),
    run('passing-sibling', {
      familyId: 'fam-shared',
      status: 'monitoring',
      createdAt: '2026-10-16T10:05:00.000Z',
      steps: [{ name: 'prepare', status: 'done' }],
    }),
    run('standalone-prep', {
      familyId: 'fam-standalone',
      status: 'failed',
      createdAt: '2026-10-16T10:00:00.000Z',
      steps: [{ name: 'prepare', status: 'failed' }],
    }),
    run('post-prepare-fail', {
      familyId: 'fam-shared',
      status: 'failed',
      createdAt: '2026-10-16T10:02:00.000Z',
      steps: [
        { name: 'prepare', status: 'done' },
        { name: 'dispatch', status: 'failed' },
      ],
    }),
  ];

  assert.deepEqual(commandCenter('active', {}, scenarioRuns), ['passing-sibling']);
  assert.deepEqual(commandCenter('failed', {}, scenarioRuns), [
    'post-prepare-fail',
    'standalone-prep',
    'superseded-prep',
  ]);
  for (const scope of ['active', 'failed', 'all'] as const) {
    assert.deepEqual(companion(scope, {}, scenarioRuns), commandCenter(scope, {}, scenarioRuns));
  }
  // All collapses superseded attempts.
  assert.deepEqual(commandCenter('all', {}, scenarioRuns), [
    'passing-sibling',
    'post-prepare-fail',
    'standalone-prep',
  ]);

  // status: 'failed' bypasses collapsing on both surfaces.
  assert.deepEqual(
    companion('all', { status: 'failed' }, scenarioRuns),
    commandCenter('all', { status: 'failed' }, scenarioRuns),
  );
  assert.deepEqual(commandCenter('all', { status: 'failed' }, scenarioRuns), [
    'post-prepare-fail',
    'standalone-prep',
    'superseded-prep',
  ]);

  // search bypasses collapsing on both surfaces.
  for (const scope of ['failed', 'all'] as const) {
    assert.deepEqual(
      companion(scope, { search: 'prepare timeout' }, scenarioRuns),
      commandCenter(scope, { search: 'prepare timeout' }, scenarioRuns),
    );
    assert.deepEqual(commandCenter(scope, { search: 'prepare timeout' }, scenarioRuns), [
      'superseded-prep',
    ]);
  }

  // When the retry finishes (monitoring -> done) and leaves Active, the unarchived failed prepare
  // attempt stays visible in Failed on both surfaces and collapses in All.
  const retryDoneRuns = [
    run('retry-done', {
      familyId: 'fam-finished',
      status: 'done',
      createdAt: '2026-10-16T10:05:00.000Z',
      steps: [{ name: 'prepare', status: 'done' }],
    }),
    run('prep-left-active', {
      familyId: 'fam-finished',
      status: 'failed',
      createdAt: '2026-10-16T10:00:00.000Z',
      steps: [{ name: 'prepare', status: 'failed' }],
    }),
  ];
  assert.deepEqual(
    companion('failed', {}, retryDoneRuns),
    commandCenter('failed', {}, retryDoneRuns),
  );
  assert.deepEqual(commandCenter('failed', {}, retryDoneRuns), ['prep-left-active']);
  assert.deepEqual(companion('all', {}, retryDoneRuns), commandCenter('all', {}, retryDoneRuns));
  assert.deepEqual(commandCenter('all', {}, retryDoneRuns), ['retry-done']);
});
