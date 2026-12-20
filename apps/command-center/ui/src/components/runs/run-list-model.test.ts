import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import {
  orderFamilyGroupsByRunList,
  type Run,
  runElapsedTimeView,
  runFamilyKey,
  runListProjection,
  type RunListRow,
} from '@farmslot/protocol';
import { runActivityView } from '@farmslot/review-dispatch';

import { colors } from '../../styles/theme-tokens.js';
import { activeSidebarRuns } from '../app-shell-nav-model.js';

import {
  activeTabCount,
  countRunListProjections,
  filterRunList,
  type FilterRunListInput,
  hasRunListFilters,
  isArchivableRun,
  partitionFilteredRunList,
  recentRunTags,
  RUN_STALE_AFTER_MS,
  runGradeColor,
  runListObservationAttributes,
  runProgressSummary,
  shouldShowRunFamilyGroups,
  shownRunCounts,
  showsRunProgress,
} from './run-list-model.js';

function run(id: string, overrides: Partial<Run> = {}): Run {
  return {
    id,
    familyId: 'family-a',
    lane: 'production',
    flowType: 'fix-bug',
    status: 'done',
    project: 'project-a',
    ticketOrPr: `BUG-${id}`,
    slotId: null,
    branch: null,
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, runner: 'codex', model: 'gpt-5', durationMs: 0 },
    createdAt: '2026-05-14T00:00:00.000Z',
    updatedAt: '2026-05-14T00:00:00.000Z',
    ...overrides,
  } as Run;
}

function filter(
  overrides: Partial<Parameters<typeof filterRunList>[0]> = {},
): readonly RunListRow[] {
  return filterRunList({
    familyFilter: '',
    familyRuns: null,
    tagFilter: '',
    tagRuns: null,
    runs: [],
    globalFilters: { projects: [], machines: [] },
    slotMachines: new Map(),
    tab: 'all',
    statusFilter: 'all',
    flowFilter: '',
    laneFilter: '',
    searchQuery: '',
    sortBy: 'newest',
    ...overrides,
  });
}

test('elapsed metadata follows the post-gate review/fix attempt instead of the gate start', () => {
  for (const role of ['review', 'review-fix'] as const) {
    const source = run('post-gate', {
      status: role === 'review' ? 'reviewing' : 'fixing',
      createdAt: '2026-10-23T00:00:00Z',
      updatedAt: '2026-10-23T02:24:00Z',
      startedAt: '2026-10-23T00:10:00Z',
      steps: [{ name: 'human-gate', status: 'running', startedAt: '2026-10-23T00:30:00Z' }],
      agentContexts: [
        {
          id: role,
          runId: 'post-gate',
          role,
          label: role,
          status: 'working',
          slotId: null,
          startedAt: '2026-10-23T00:30:00Z',
          attemptStartedAt: '2026-10-23T02:06:00Z',
        },
      ],
    });
    const activity = runActivityView(source);
    assert(activity);
    const view = runElapsedTimeView(
      { ...source, steps: activity.steps },
      Date.parse('2026-10-23T02:24:00Z'),
    );
    assert.equal(view.label, `2h 14m total · ${role === 'review' ? 'review' : 'fix'} 18m`);
  }
});

test('runGradeColor maps semantic grades to status colors', () => {
  assert.equal(runGradeColor('good'), colors.statusOk);
  assert.equal(runGradeColor('ok'), colors.statusWarn);
  assert.equal(runGradeColor('bad'), colors.statusFail);
  assert.equal(runGradeColor('unknown'), colors.textMuted);
});

test('filterRunList applies machine filters via slot id prefix', () => {
  const macwork = run('1', { slotId: 'macwork-mm-4', status: 'done' });
  const mini = run('2', { slotId: 'mini-mm-1', status: 'done' });
  const unslotted = run('3', { status: 'done' });

  assert.deepEqual(
    filter({
      runs: [macwork, mini, unslotted],
      globalFilters: { projects: [], machines: ['macwork'] },
      tab: 'history',
    }).map((item) => item.id),
    ['1'],
  );
});

test('filterRunList matches machine filter via find-slot selectedSlot when slotId is null', () => {
  const macwork = run('1', {
    slotId: null,
    status: 'preparing',
    steps: [
      {
        name: 'find-slot',
        status: 'done',
        outputs: { selectedSlot: 'macwork-ff-4' },
      },
    ],
  });
  const mini = run('2', { slotId: 'mini-mm-1', status: 'done' });

  assert.deepEqual(
    filter({
      runs: [macwork, mini],
      globalFilters: { projects: [], machines: ['macwork'] },
      tab: 'active',
    }).map((item) => item.id),
    ['1'],
  );
});

test('filterRunList applies family, project, tab, status, flow, lane, and search filters', () => {
  const matching = run('1', {
    status: 'failed',
    flowType: 'review-pr',
    lane: 'comparison',
    summary: 'Needs operator review',
  });
  const wrongProject = run('2', { project: 'project-b', status: 'failed' });
  const wrongFamily = run('3', { familyId: 'family-b', status: 'failed' });
  const done = run('4', { status: 'done', summary: 'Needs operator review' });

  assert.deepEqual(
    filter({
      runs: [wrongProject],
      familyFilter: 'family-a',
      familyRuns: [matching, wrongFamily, done],
      globalFilters: { projects: ['project-a'], machines: [] },
      tab: 'all',
      statusFilter: 'failed',
      flowFilter: 'review-pr',
      laneFilter: 'comparison',
      searchQuery: 'operator',
    }).map((item) => item.id),
    ['1'],
  );
});

test('filterRunList active tab keeps unarchived failed runs; history keeps terminal runs', () => {
  const active = run('active', { status: 'monitoring' });
  const held = run('held', {
    status: 'failed',
    steps: [{ name: 'complete', status: 'failed', outputs: { gatePrerequisiteRefusal: {} } }],
  });
  const failed = run('failed', { status: 'failed' });
  const done = run('done', { status: 'done' });

  assert.deepEqual(
    filter({ runs: [active, held, failed, done], tab: 'active', statusFilter: 'done' }).map(
      (item) => item.id,
    ),
    ['active', 'held', 'failed'],
  );
  assert.deepEqual(
    filter({ runs: [active, held, failed, done], tab: 'history' }).map((item) => item.id),
    ['held', 'failed', 'done'],
  );
});

test('filterRunList machine filter uses the fleet slot machine before the slot id prefix', () => {
  const demo = run('demo', { slotId: 'demo-work-1' });
  const macwork = run('macwork', { slotId: 'macwork-mm-4' });

  assert.deepEqual(
    filter({
      runs: [demo, macwork],
      globalFilters: { projects: [], machines: ['farmslot-demo'] },
      slotMachines: new Map([['demo-work-1', 'farmslot-demo']]),
    }).map((item) => item.id),
    ['demo'],
  );
});

test('filterRunList keeps every run in order when no filters or sort apply', () => {
  const runs = [run('one'), run('two')];

  assert.deepEqual(filter({ runs }), runs);
});

test('filterRunList sorts by oldest, duration, and grade', () => {
  const low = run('low', {
    createdAt: '2026-05-14T02:00:00.000Z',
    metrics: { nudgeCount: 0, runner: 'codex', model: 'gpt-5', durationMs: 10 },
    humanGrade: { recipe_semantic: 'bad' } as Run['humanGrade'],
  });
  const high = run('high', {
    createdAt: '2026-05-14T01:00:00.000Z',
    metrics: { nudgeCount: 0, runner: 'codex', model: 'gpt-5', durationMs: 30 },
    humanGrade: { recipe_semantic: 'good' } as Run['humanGrade'],
  });
  const mid = run('mid', {
    createdAt: '2026-05-14T03:00:00.000Z',
    metrics: { nudgeCount: 0, runner: 'codex', model: 'gpt-5', durationMs: 20 },
    humanGrade: { recipe_semantic: 'ok' } as Run['humanGrade'],
  });

  assert.deepEqual(
    filter({ runs: [low, high, mid], sortBy: 'oldest' }).map((item) => item.id),
    ['high', 'low', 'mid'],
  );
  assert.deepEqual(
    filter({ runs: [low, high, mid], sortBy: 'duration' }).map((item) => item.id),
    ['high', 'mid', 'low'],
  );
  assert.deepEqual(
    filter({ runs: [low, high, mid], sortBy: 'grade' }).map((item) => item.id),
    ['high', 'mid', 'low'],
  );
});

test('filterRunList sorts inventory columns deterministically', () => {
  const zeta = run('zeta', {
    project: 'zeta-farm',
    flowType: 'review-pr',
    status: 'monitoring',
  });
  const alpha = run('alpha', {
    project: 'alpha-farm',
    flowType: 'dev',
    status: 'failed',
  });

  assert.deepEqual(
    filter({ runs: [zeta, alpha], sortBy: 'project' }).map((item) => item.id),
    ['alpha', 'zeta'],
  );
  assert.deepEqual(
    filter({ runs: [zeta, alpha], sortBy: 'flow' }).map((item) => item.id),
    ['alpha', 'zeta'],
  );
  assert.deepEqual(
    filter({ runs: [zeta, alpha], sortBy: 'status' }).map((item) => item.id),
    ['alpha', 'zeta'],
  );
  assert.deepEqual(
    filter({ runs: [zeta, alpha], sortBy: 'project-desc' }).map((item) => item.id),
    ['zeta', 'alpha'],
  );
  assert.deepEqual(
    filter({ runs: [zeta, alpha], sortBy: 'flow-desc' }).map((item) => item.id),
    ['zeta', 'alpha'],
  );
  assert.deepEqual(
    filter({ runs: [zeta, alpha], sortBy: 'status-desc' }).map((item) => item.id),
    ['zeta', 'alpha'],
  );
});

test('filterRunList sorts ref/slot/runner inventory columns (not newest)', () => {
  const a = run('a', {
    ticketOrPr: 'BUG-2',
    slotId: 'mini-ff-2',
    metrics: { nudgeCount: 0, runner: 'codex', model: 'gpt-5', durationMs: 0 },
  });
  const b = run('b', {
    ticketOrPr: 'BUG-1',
    slotId: 'mini-ff-1',
    metrics: { nudgeCount: 0, runner: 'claude', model: 'opus', durationMs: 0 },
  });
  assert.deepEqual(
    filter({ runs: [a, b], sortBy: 'ref' }).map((item) => item.id),
    ['b', 'a'],
  );
  assert.deepEqual(
    filter({ runs: [a, b], sortBy: 'slot' }).map((item) => item.id),
    ['b', 'a'],
  );
  assert.deepEqual(
    filter({ runs: [a, b], sortBy: 'runner' }).map((item) => item.id),
    ['b', 'a'],
  );
  assert.deepEqual(
    filter({ runs: [a, b], sortBy: 'ref-desc' }).map((item) => item.id),
    ['a', 'b'],
  );
});

test('filterRunList sorts Updated column by updatedAt not createdAt', () => {
  const olderUpdate = run('older-update', {
    createdAt: '2026-07-20T00:00:00.000Z',
    updatedAt: '2026-07-21T00:00:00.000Z',
  });
  const newerUpdate = run('newer-update', {
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z',
  });
  assert.deepEqual(
    filter({ runs: [olderUpdate, newerUpdate], sortBy: 'updated-desc' }).map((item) => item.id),
    ['newer-update', 'older-update'],
  );
  assert.deepEqual(
    filter({ runs: [olderUpdate, newerUpdate], sortBy: 'updated' }).map((item) => item.id),
    ['older-update', 'newer-update'],
  );
});

test('filterRunList applies exact tag filters and includes tags in text search', () => {
  const demo = run('demo', { tags: ['demo', 'launch-review'] });
  const other = run('other', { tags: ['regression'] });

  assert.deepEqual(
    filter({ runs: [demo, other], tagFilter: 'demo' }).map((item) => item.id),
    ['demo'],
  );
  assert.deepEqual(
    filter({ runs: [demo, other], searchQuery: 'launch' }).map((item) => item.id),
    ['demo'],
  );
});

test('isArchivableRun accepts terminal runs and settled blocked runs only', () => {
  const settledBlocked = {
    status: 'blocked' as const,
    steps: [{ name: 'monitor', status: 'done' as const }],
    decisions: [],
  };
  assert.equal(isArchivableRun(settledBlocked), true);
  assert.equal(isArchivableRun({ ...settledBlocked, status: 'done' }), true);
  assert.equal(
    isArchivableRun({
      ...settledBlocked,
      decisions: [
        {
          id: 'd',
          type: 'engine_human_gate',
          title: 't',
          description: 'd',
          actions: [],
          createdAt: '2026-09-19T00:00:00.000Z',
        } as { resolvedAt?: string },
      ],
    }),
    false,
    'a gate-blocked run is a live wait',
  );
  assert.equal(isArchivableRun({ ...settledBlocked, status: 'monitoring' }), false);
});

function summarize(...args: Parameters<typeof runProgressSummary>) {
  const summary = runProgressSummary(...args);
  assert.ok(summary);
  return summary;
}

test('run progress shows a validated operator and clears it on resume', () => {
  const now = Date.parse('2026-05-14T05:00:00.000Z');
  const waiting = run('operator', {
    status: 'monitoring',
    waitingForOperator: {
      who: 'fixture-operator',
      reason: 'Review approach',
      since: '2026-05-14T00:00:00Z',
      contextId: 'worker',
      attemptId: 'attempt',
    },
  });
  assert.equal(summarize(waiting, now).text, 'Waiting on operator: fixture-operator');
  assert.notEqual(
    summarize({ ...waiting, waitingForOperator: undefined }, now).text,
    'Waiting on operator: fixture-operator',
  );
});

test('run progress: a pending gate names its primary action, however old', () => {
  const now = Date.parse('2026-05-14T05:00:00.000Z');
  const summary = summarize(
    run('gate', {
      status: 'blocked',
      steps: [{ name: 'ci-watch', status: 'running', startedAt: '2026-05-14T00:10:00.000Z' }],
      decisions: [
        {
          id: 'd1',
          type: 'engine_ci_timeout',
          title: 'CI made no progress',
          description: '',
          createdAt: '2026-05-14T01:00:00.000Z',
          actions: [
            { id: 'stop', label: 'Stop watching', style: 'secondary' },
            { id: 'keep', label: 'Keep watching', style: 'primary' },
          ],
        },
      ],
    } as Partial<Run>),
    now,
  );
  assert.equal(summary.kind, 'gate');
  assert.equal(summary.text, 'CI made no progress → Keep watching');
  assert.equal(summary.lastProgressAgo, '4h ago');
});

test('run progress: stale after 20 minutes while CI progress keeps it current', () => {
  const started = Date.parse('2026-05-14T01:00:00.000Z');
  const watching = run('watch', {
    status: 'ci-watching',
    // updatedAt moves on unrelated writes; it is not progress.
    updatedAt: '2026-05-14T01:59:00.000Z',
    steps: [
      {
        name: 'complete',
        status: 'done',
        startedAt: '2026-05-14T00:55:00.000Z',
        completedAt: '2026-05-14T01:00:00.000Z',
      },
      {
        name: 'ci-watch',
        status: 'running',
        detail: 'waiting for checks',
        startedAt: '2026-05-14T01:00:00.000Z',
      },
    ],
  } as Partial<Run>);
  const before = summarize(watching, started + RUN_STALE_AFTER_MS - 60_000);
  assert.equal(before.kind, 'step');
  assert.equal(before.text, 'ci-watch: waiting for checks');
  assert.equal(before.lastProgressAgo, '19m ago');
  const after = summarize(watching, started + RUN_STALE_AFTER_MS + 1);
  assert.equal(after.kind, 'stale');
  assert.equal(after.text, 'Stale · no progress for 20m');
  const ciProgress = summarize(
    {
      ...watching,
      ciWatchState: {
        lastProgressAt: '2026-05-14T01:10:00.000Z',
        consecutiveAttempts: 0,
        totalAttempts: 0,
        skips: 0,
      },
    },
    started + RUN_STALE_AFTER_MS,
  );
  assert.equal(ciProgress.kind, 'step', 'CI-watch progress counts');
  assert.equal(ciProgress.lastProgressAgo, '10m ago');
});

test('run progress keeps a recorded worker finish through monitor replay and reattachment', () => {
  const complete = '2026-11-18T13:14:00.000Z';
  const replay = '2026-11-18T13:22:00.000Z';
  const reattach = '2026-11-18T13:28:00.000Z';
  const monitoring = run('signal-waiting', {
    status: 'monitoring',
    statusChangedAt: replay,
    steps: [
      {
        name: 'monitor',
        status: 'running',
        startedAt: replay,
        outputs: {
          workerSignal: { status: 'complete', timestamp: complete, attemptId: 'current' },
        },
      },
    ],
    agentContexts: [
      {
        id: 'fix-bug',
        role: 'fix-bug',
        label: 'Worker',
        status: 'working',
        runId: 'signal-waiting',
        slotId: null,
        signalAttemptId: 'current',
        attemptStartedAt: '2026-11-18T13:00:00.000Z',
        lastSignalAt: complete,
      },
    ],
    recoveryAttempts: [
      {
        id: 'replay',
        attempt: 1,
        stepName: 'monitor',
        startedAt: replay,
        status: 'started',
        triggeredBy: 'operator',
      },
    ],
  });
  const after = {
    ...monitoring,
    steps: [{ ...monitoring.steps[0], startedAt: reattach }],
    agentContexts: monitoring.agentContexts?.map((context) => ({
      ...context,
      lastSignalAt: reattach,
      updatedAt: reattach,
    })),
  };
  for (const row of [monitoring, after]) {
    const progress = summarize(row, Date.parse('2026-11-18T13:33:00.000Z'));
    assertMatchKind(progress, 'step', 'Worker finished; monitor has not advanced');
    assert.equal(progress.lastProgressAt, replay);
    const stale = summarize(row, Date.parse('2026-11-18T13:43:00.000Z'));
    assertMatchKind(
      stale,
      'stale',
      'Stale · no progress for 21m · Worker finished; monitor has not advanced',
    );
  }
  const nextStep = summarize(
    {
      ...after,
      status: 'reviewing',
      steps: [
        { ...after.steps[0], status: 'done' },
        { name: 'review', status: 'running' },
      ],
    },
    Date.parse('2026-11-18T13:33:00.000Z'),
  );
  assertMatchKind(nextStep, 'step', 'review');
});

test('a stale blocked run shows a recorded worker finish only if it stopped at monitor', () => {
  // The worker completed at 13:14, then push verification blocked the run at 13:22.
  const stoppedAt = '2026-11-18T13:22:00.000Z';
  const now = Date.parse('2026-11-18T13:56:00.000Z');
  const monitor = {
    name: 'monitor',
    status: 'done' as const,
    completedAt: stoppedAt,
    outputs: {
      workerSignal: {
        status: 'complete',
        timestamp: '2026-11-18T13:14:00.000Z',
        attemptId: 'worker',
      },
      pushVerification: { verified: false, aborted: false },
    },
  };
  const review = { name: 'review', status: 'skipped' as const };
  const complete = { name: 'complete', status: 'pending' as const };
  const blocked = run('blocked-worker', {
    status: 'blocked',
    statusChangedAt: stoppedAt,
    steps: [monitor, review, complete],
  });
  const finished = summarize(blocked, now);
  assertMatchKind(finished, 'stale', 'Stale · no progress for 34m · Worker finished');
  assert.equal(finished.lastProgressAt, stoppedAt);
  assert.equal(runProgressSummary(blocked, Date.parse(stoppedAt) + 20 * 60_000), null);

  for (const steps of [
    [monitor, { ...review, status: 'failed' as const }, complete],
    [monitor, { ...review, status: 'running' as const }, complete],
    [{ ...monitor, outputs: { workerSignal: { status: 'blocked' } } }, review, complete],
    [{ ...monitor, outputs: undefined }, review, complete],
  ]) {
    assertMatchKind(summarize({ ...blocked, steps }, now), 'stale', 'Stale · no progress for 34m');
  }
});

test('run progress: a restart re-entering a step is not progress; a Resume is', () => {
  const now = Date.parse('2026-05-14T03:00:00.000Z');
  const ciWatch = (statusChangedAt: string) =>
    run('ci', {
      status: 'ci-watching',
      statusChangedAt,
      steps: [
        { name: 'complete', status: 'done', completedAt: '2026-05-14T01:00:00.000Z' },
        // Re-entered at 02:59, by a gateway restart or by a Resume.
        { name: 'ci-watch', status: 'running', startedAt: '2026-05-14T02:59:00.000Z' },
      ],
      ciWatchState: {
        lastProgressAt: '2026-05-14T01:30:00.000Z',
        consecutiveAttempts: 0,
        totalAttempts: 0,
        skips: 0,
      },
    });
  // A restart re-applies the same status, so the status clock stays put.
  const restarted = summarize(ciWatch('2026-05-14T01:00:00.000Z'), now);
  assert.equal(restarted.kind, 'stale');
  assert.equal(restarted.lastProgressAgo, '1h ago');
  const legacyRestarted = summarize(
    { ...ciWatch('2026-05-14T01:00:00.000Z'), statusChangedAt: undefined },
    now,
  );
  assert.equal(legacyRestarted.kind, 'stale');
  assert.equal(legacyRestarted.lastProgressAgo, '1h ago');
  // A Resume after a two-hour pause changes the status.
  const resumed = summarize(ciWatch('2026-05-14T02:59:00.000Z'), now);
  assert.equal(resumed.kind, 'step');
  assert.equal(resumed.lastProgressAgo, '1m ago');
});

test('run progress: terminal runs omit progress and blocked runs can show it', () => {
  assert.equal(showsRunProgress(run('active', { status: 'monitoring' })), true);
  assert.equal(showsRunProgress(run('done', { status: 'done' })), false);
  assert.equal(showsRunProgress(run('failed', { status: 'failed' })), false);
  assert.equal(showsRunProgress(run('settled', { status: 'blocked' })), true);
  assert.equal(
    showsRunProgress(
      run('gated', {
        status: 'blocked',
        decisions: [
          {
            id: 'd',
            type: 'engine_human_gate',
            title: 'Approve',
            description: '',
            createdAt: '2026-05-14T01:00:00.000Z',
            actions: [],
          },
        ],
      }),
    ),
    true,
  );
});

test('run progress: a finished interactive worker or a pause waits on the operator', () => {
  const now = Date.parse('2026-05-14T03:00:00.000Z');
  const held = summarize(
    run('held', {
      status: 'paused',
      steps: [
        {
          name: 'monitor',
          status: 'running',
          startedAt: '2026-05-14T00:00:00.000Z',
          // Held at 01:30, after a 90-minute task.
          durationMs: 90 * 60_000,
          detail: 'Worker finished; waiting for operator action',
          outputs: { awaitingOperator: true },
        },
      ],
    }),
    now,
  );
  assert.equal(held.kind, 'gate');
  assert.equal(held.text, 'Worker finished; waiting for operator action');
  assert.equal(held.lastProgressAgo, '1h ago');
  const paused = summarize(
    run('paused', {
      status: 'paused',
      steps: [{ name: 'monitor', status: 'running', startedAt: '2026-05-14T00:00:00.000Z' }],
    }),
    now,
  );
  assertMatchKind(paused, 'gate', 'Paused');
});

function assertMatchKind(
  summary: NonNullable<ReturnType<typeof runProgressSummary>>,
  kind: string,
  text: string,
): void {
  assert.equal(summary.kind, kind);
  assert.equal(summary.text, text);
}

test('run progress: structured runner activity keeps a long monitor moving', () => {
  const now = Date.parse('2026-05-14T03:00:00.000Z');
  const monitoring = (lastStructuredProgressAt?: string) =>
    run('monitoring', {
      status: 'monitoring',
      statusChangedAt: '2026-05-14T01:00:00.000Z',
      steps: [{ name: 'monitor', status: 'running', startedAt: '2026-05-14T01:00:00.000Z' }],
      monitorState: {
        nudgeCount: 0,
        startedAt: '2026-05-14T01:00:00.000Z',
        lastPollAt: '2026-05-14T02:59:00.000Z',
        ...(lastStructuredProgressAt ? { lastStructuredProgressAt } : {}),
      },
    });
  assert.equal(summarize(monitoring('2026-05-14T02:55:00.000Z'), now).kind, 'step');
  // Polling alone is not progress.
  assert.equal(summarize(monitoring(), now).kind, 'stale');
});

test('run progress: a worker held for reconciliation waits on the operator', () => {
  const summary = summarize(
    run('uncertain', {
      status: 'blocked',
      steps: [
        {
          name: 'dispatch',
          status: 'failed',
          detail: 'Prompt delivery uncertain; reconcile the worker',
          completedAt: '2026-05-14T01:00:00.000Z',
          outputs: { promptDeliveryUncertain: true },
        },
      ],
    }),
    Date.parse('2026-05-14T03:00:00.000Z'),
  );
  assertMatchKind(summary, 'gate', 'Prompt delivery uncertain; reconcile the worker');
});

test('run progress: a record with no valid timestamp has no summary', () => {
  assert.equal(runProgressSummary(run('broken', { createdAt: 'not a date' })), null);
});

test('family and tag views show the live copy of each run', () => {
  const snapshot = run('r1', { status: 'monitoring', tags: ['perf'] });
  const live = run('r1', {
    status: 'blocked',
    tags: ['perf'],
    decisions: [
      {
        id: 'gate',
        type: 'engine_human_gate',
        title: 'Approve',
        description: '',
        createdAt: '2026-05-14T01:00:00.000Z',
        actions: [],
      },
    ],
  });
  const other = run('r2', { status: 'monitoring', familyId: 'family-b' });
  const family = filter({ familyFilter: 'family-a', familyRuns: [snapshot], runs: [live, other] });
  assert.deepEqual(family, [live]);
  const tagged = filter({ tagFilter: 'perf', tagRuns: [snapshot], runs: [live, other] });
  assert.deepEqual(tagged, [live]);
});

test('run progress: a held run waits on its decision, not on the output review it holds', () => {
  const now = Date.parse('2026-10-18T12:00:00.000Z');
  const summary = summarize(
    run('held', {
      status: 'needs-decision',
      decisions: [
        {
          id: 'output-1',
          type: 'engine_output_review',
          title: 'Review run output',
          description: '',
          createdAt: '2026-10-18T11:00:00.000Z',
          actions: [{ id: 'close-run', label: 'Close run', style: 'primary' }],
        },
      ],
    }),
    now,
  );
  assert.equal(summary.kind, 'gate');
  assert.equal(summary.text, 'Needs decision');
});

test('projection counts match what the run list itself selects from the same runs', () => {
  const runs = [
    run('a', { status: 'monitoring', tags: ['nightly'], slotId: 'mini-1' }),
    run('b', { project: 'project-b', flowType: 'qa', familyId: 'family-b' }),
    run('c', {
      status: 'failed',
      lane: 'comparison',
      familyId: 'family-b',
      summary: 'flaky login',
    }),
    run('d', { status: 'cancelled', archivedAt: '2026-05-15T00:00:00.000Z' }),
  ];
  const projections = runs.map(runListProjection);
  const base = {
    familyFilter: '',
    tagFilter: '',
    globalFilters: { projects: [], machines: [] },
    slotMachines: new Map([['mini-1', 'mini']]),
    tab: 'all' as const,
    statusFilter: 'all' as const,
    flowFilter: '' as const,
    laneFilter: '' as const,
    searchQuery: '',
  };
  for (const filters of [
    base,
    { ...base, tab: 'active' as const },
    { ...base, tab: 'history' as const, statusFilter: 'failed' as const },
    { ...base, familyFilter: 'family-b' },
    { ...base, tagFilter: 'nightly' },
    { ...base, globalFilters: { projects: ['project-b'], machines: [] } },
    { ...base, globalFilters: { projects: [], machines: ['mini'] } },
    { ...base, flowFilter: 'qa' as const },
    { ...base, laneFilter: 'comparison' as const },
    { ...base, laneFilter: 'product' as const },
    { ...base, searchQuery: 'flaky' },
  ]) {
    const rows = filter({ ...filters, runs, familyRuns: filters.familyFilter ? runs : null });
    assert.deepEqual(
      countRunListProjections(projections, filters),
      { total: runs.length, filtered: rows.length },
      JSON.stringify({ ...filters, slotMachines: undefined }),
    );
  }
});

test('projection counts cover runs whose rows a view does not hold', () => {
  const runs = [run('a'), run('b'), run('c', { tags: ['nightly'] })];
  const held = runs.slice(0, 2);
  const filters = {
    familyFilter: '',
    tagFilter: '',
    globalFilters: { projects: [], machines: [] },
    slotMachines: new Map<string, string>(),
    tab: 'all' as const,
    statusFilter: 'all' as const,
    flowFilter: '' as const,
    laneFilter: '' as const,
    searchQuery: '',
  };
  assert.equal(filter({ ...filters, runs: held }).length, 2);
  assert.deepEqual(countRunListProjections(runs.map(runListProjection), filters), {
    total: 3,
    filtered: 3,
  });
  assert.deepEqual(
    countRunListProjections(runs.map(runListProjection), { ...filters, tagFilter: 'nightly' }),
    { total: 3, filtered: 1 },
  );
});

test("the run list's read state is exposed on its host for proofs and the reconnect baseline", () => {
  assert.deepEqual(runListObservationAttributes({ status: 'ready', observedAt: 1_700_000 }), {
    'data-runs-status': 'ready',
    'data-runs-observed-at': '1700000',
  });
  assert.deepEqual(runListObservationAttributes({ status: 'loading' }), {
    'data-runs-status': 'loading',
    'data-runs-observed-at': '',
  });
});

test('run progress counts a step timestamp and goes stale just after 20 minutes', () => {
  const progressAt = '2026-11-18T04:02:48.046Z';
  const at = Date.parse(progressAt);
  const reconciling = run('652dbeec', {
    status: 'reconciling',
    createdAt: '2026-11-18T00:57:52.147Z',
    updatedAt: '2026-11-18T04:22:48.046Z',
    steps: [
      {
        name: 'monitor',
        status: 'running',
        startedAt: '2026-11-18T02:20:29.596Z',
        lastProgressAt: progressAt,
      },
    ],
  });

  const before = summarize(reconciling, at + 20 * 60_000);
  assert.equal(before.kind, 'step');
  assert.equal(before.lastProgressAt, progressAt);
  assertMatchKind(
    summarize(reconciling, at + 20 * 60_000 + 1),
    'stale',
    'Stale · no progress for 20m',
  );
  assertMatchKind(
    summarize(reconciling, at + 270 * 60_000),
    'stale',
    'Stale · no progress for 4h 30m',
  );
});

test('run progress uses a settled step start when a blocked row lacks recorded completion', () => {
  const at = Date.parse('2026-11-18T07:14:39.963Z');
  const blocked = run('0d6e97c2', {
    status: 'blocked',
    createdAt: '2026-11-18T07:11:07.884Z',
    steps: [{ name: 'monitor', status: 'done', startedAt: new Date(at).toISOString() }],
  });
  assert.equal(showsRunProgress(blocked), true);
  assert.equal(runProgressSummary(blocked, at + 19 * 60_000), null);
  const stale = summarize(blocked, at + 21 * 60_000);
  assert.equal(stale.lastProgressAt, new Date(at).toISOString());
  assertMatchKind(stale, 'stale', 'Stale · no progress for 21m');
});

test('run progress leaves operator waits and terminal outcomes alone', () => {
  const now = Date.parse('2026-11-18T12:00:00.000Z');
  for (const status of ['human-gating', 'needs-decision'] as const)
    assert.equal(summarize(run(status, { status }), now).kind, 'gate');
  for (const status of ['done', 'cancelled', 'failed'] as const)
    assert.equal(runProgressSummary(run(status, { status }), now), null);
});

test('All lanes keep newest-first order across lanes; Product hides evals and Evals isolates them', () => {
  const at = (hour: number) => `2026-12-1${hour}T00:00:00.000Z`;
  // The shared run list arrives newest first.
  const runs = [
    run('eval-new', {
      lane: 'comparison',
      familyId: 'family-e',
      createdAt: at(4),
      updatedAt: at(4),
    }),
    run('product-mid', { familyId: 'family-p', createdAt: at(3), updatedAt: at(3) }),
    run('eval-old', {
      lane: 'comparison',
      familyId: 'family-e',
      createdAt: at(2),
      updatedAt: at(5),
    }),
    run('validation-old', {
      lane: 'validation',
      familyId: 'family-v',
      createdAt: at(1),
      updatedAt: at(1),
    }),
  ];
  assert.deepEqual(
    filter({ runs }).map((item) => item.id),
    ['eval-new', 'product-mid', 'eval-old', 'validation-old'],
  );
  assert.deepEqual(
    filter({ runs, sortBy: 'updated-desc' }).map((item) => item.id),
    ['eval-old', 'eval-new', 'product-mid', 'validation-old'],
  );
  assert.deepEqual(
    orderFamilyGroupsByRunList(filter({ runs })).map((group) => group.familyId),
    ['family-e', 'family-p', 'family-v'],
  );
  assert.deepEqual(
    orderFamilyGroupsByRunList(filter({ runs, sortBy: 'oldest' })).map((group) => group.familyId),
    ['family-v', 'family-e', 'family-p'],
  );
  assert.deepEqual(
    filter({ runs, laneFilter: 'product' }).map((item) => item.id),
    ['product-mid', 'validation-old'],
  );
  assert.deepEqual(
    filter({ runs, laneFilter: 'comparison' }).map((item) => item.id),
    ['eval-new', 'eval-old'],
  );
  // A family view keeps its runs in their own order.
  assert.deepEqual(
    filter({ runs, familyFilter: 'family-e', familyRuns: runs }).map((item) => item.id),
    ['eval-new', 'eval-old'],
  );
});

test('quick tags list the most recently touched tags first and keep the active tag', () => {
  const runs = [
    { tags: ['Old', 'shared'], createdAt: '2026-12-01', updatedAt: '2026-12-01' },
    { tags: ['new'], createdAt: '2026-12-03', updatedAt: '2026-12-03' },
    { tags: ['shared'], createdAt: '2026-12-02', updatedAt: '2026-12-04' },
    { tags: undefined, createdAt: '2026-12-05', updatedAt: '2026-12-05' },
  ];
  assert.deepEqual(recentRunTags(runs, 8), ['shared', 'new', 'old']);
  assert.deepEqual(recentRunTags(runs, 2), ['shared', 'new']);
  assert.deepEqual(recentRunTags(runs, 2, 'old'), ['shared', 'new', 'old']);
  assert.deepEqual(recentRunTags(runs, 2, 'gone'), ['shared', 'new', 'gone']);
});

test('quick tags rank once per loaded run array, so Search renders on the same rows reuse it', () => {
  const runs = [{ tags: ['a'], createdAt: '2026-12-01', updatedAt: '2026-12-01' }];
  const first = recentRunTags(runs, 8);
  // Same array reference: the ranking is reused, even if a row changed in place.
  runs[0].tags = ['b'];
  assert.equal(recentRunTags(runs, 8), first);
  assert.equal(recentRunTags(runs, 8, 'a'), first);
  // A new array (a list refresh) ranks again.
  assert.deepEqual(recentRunTags([...runs], 8), ['b']);
});

test('Clear filters shows for any filter but not for the plain Active or All view', () => {
  const none = {
    tab: 'all' as const,
    laneFilter: '' as const,
    statusFilter: 'all' as const,
    flowFilter: '' as const,
    tagFilter: '',
    familyFilter: '',
    searchQuery: '  ',
  };
  assert.equal(hasRunListFilters(none), false);
  assert.equal(hasRunListFilters({ ...none, tab: 'active' }), false);
  assert.equal(hasRunListFilters({ ...none, tab: 'history' }), true);
  assert.equal(hasRunListFilters({ ...none, laneFilter: 'comparison' }), true);
  assert.equal(hasRunListFilters({ ...none, statusFilter: 'failed' }), true);
  assert.equal(hasRunListFilters({ ...none, flowFilter: 'qa' }), true);
  assert.equal(hasRunListFilters({ ...none, tagFilter: 'x' }), true);
  assert.equal(hasRunListFilters({ ...none, familyFilter: 'f' }), true);
  assert.equal(hasRunListFilters({ ...none, searchQuery: 'pr' }), true);
});

test('partitionFilteredRunList collapses superseded failed prepare attempts and honors all bypasses', () => {
  const prepFail = run('prep-fail', {
    familyId: 'fam-rec',
    status: 'failed',
    ticketOrPr: 'BUG-PREP-FAIL',
    summary: 'Transient slot setup timeout',
    createdAt: '2026-05-14T10:00:00.000Z',
    steps: [
      { name: 'prepare', status: 'failed' },
      { name: 'dispatch', status: 'pending' },
    ],
  });
  const passing = run('pass-retry', {
    familyId: 'fam-rec',
    status: 'monitoring',
    ticketOrPr: 'BUG-PASS',
    summary: 'Retry recovered',
    createdAt: '2026-05-14T10:05:00.000Z',
    steps: [{ name: 'prepare', status: 'done' }],
  });
  const standaloneFail = run('solo-prep-fail', {
    familyId: 'fam-solo',
    status: 'failed',
    createdAt: '2026-05-14T10:00:00.000Z',
    steps: [{ name: 'prepare', status: 'failed' }],
  });
  const postPrepareFail = run('post-prep-fail', {
    familyId: 'fam-rec',
    status: 'failed',
    createdAt: '2026-05-14T10:01:00.000Z',
    steps: [
      { name: 'prepare', status: 'done' },
      { name: 'dispatch', status: 'failed' },
    ],
  });
  const runs = [passing, postPrepareFail, prepFail, standaloneFail];

  const baseInput = {
    familyFilter: '',
    familyRuns: null,
    tagFilter: '',
    tagRuns: null,
    runs,
    globalFilters: { projects: [], machines: [] },
    slotMachines: new Map<string, string>(),
    tab: 'active' as const,
    statusFilter: 'all' as const,
    flowFilter: '' as const,
    laneFilter: '' as const,
    searchQuery: '',
    sortBy: 'newest' as const,
  };

  // Default active view collapses prep-fail under project-a::fam-rec while keeping post-prep & solo.
  const defaultView = partitionFilteredRunList(baseInput);
  assert.deepEqual(
    defaultView.visible.map((item) => item.id),
    ['pass-retry', 'post-prep-fail', 'solo-prep-fail'],
  );
  assert.deepEqual(
    (defaultView.collapsedByFamily.get('project-a::fam-rec') ?? []).map((item) => item.id),
    ['prep-fail'],
  );

  // Bypass 1: statusFilter === 'failed'
  const failedView = partitionFilteredRunList({
    ...baseInput,
    tab: 'all',
    statusFilter: 'failed',
  });
  assert.deepEqual(
    failedView.visible.map((item) => item.id),
    ['post-prep-fail', 'prep-fail', 'solo-prep-fail'],
  );
  assert.equal(failedView.collapsedByFamily.size, 0);

  // Active lists no outcome, so an outcome chosen in All unfolds nothing here.
  const activeFailed = partitionFilteredRunList({ ...baseInput, statusFilter: 'failed' });
  assert.deepEqual(activeFailed, defaultView);

  // Bypass 2: manageMode === true
  const manageView = partitionFilteredRunList({ ...baseInput, manageMode: true });
  assert.deepEqual(
    manageView.visible.map((item) => item.id),
    ['pass-retry', 'post-prep-fail', 'prep-fail', 'solo-prep-fail'],
  );
  assert.equal(manageView.collapsedByFamily.size, 0);

  // Bypass 3: non-empty searchQuery matching the superseded failed prepare run
  const searchView = partitionFilteredRunList({ ...baseInput, searchQuery: 'slot setup timeout' });
  assert.deepEqual(
    searchView.visible.map((item) => item.id),
    ['prep-fail'],
  );
  assert.equal(searchView.collapsedByFamily.size, 0);

  // Bypass 4: selectedRunId deep link targeting the superseded failed prepare run
  const deepLinkView = partitionFilteredRunList({ ...baseInput, selectedRunId: 'prep-fail' });
  assert.deepEqual(
    deepLinkView.visible.map((item) => item.id),
    ['pass-retry', 'post-prep-fail', 'prep-fail', 'solo-prep-fail'],
  );
  assert.equal(deepLinkView.collapsedByFamily.size, 0);
});

test('the Active badge and tab count the cards shown, not collapsed failed prepares', () => {
  const trial = (index: number, retry: boolean) =>
    run(`trial-${index}-${retry ? 'r1b' : 'r1'}`, {
      familyId: 'fam-trials',
      status: retry ? 'monitoring' : 'failed',
      summary: `Trial ${index}`,
      createdAt: `2026-05-14T1${retry ? 1 : 0}:0${index}:00.000Z`,
      steps: [{ name: 'prepare', status: retry ? 'done' : 'failed' }],
    });
  const running = [1, 2, 3].map((index) => trial(index, true));
  const superseded = [1, 2, 3].map((index) => trial(index, false));
  const solo = run('solo-prep-fail', {
    familyId: 'fam-solo',
    status: 'failed',
    project: 'project-b',
    steps: [{ name: 'prepare', status: 'failed' }],
  });
  const input = {
    familyFilter: '',
    familyRuns: null,
    tagFilter: '',
    tagRuns: null,
    runs: [...running, ...superseded],
    globalFilters: { projects: [] as string[], machines: [] },
    slotMachines: new Map<string, string>(),
    tab: 'active' as const,
    statusFilter: 'all' as const,
    flowFilter: '' as const,
    laneFilter: '' as const,
    searchQuery: '',
    sortBy: 'newest' as const,
  };
  const badge = (view: typeof input) =>
    activeSidebarRuns(view.runs, view.globalFilters, [], Number.MAX_SAFE_INTEGER).length;

  assert.equal(filterRunList(input).length, 3);
  assert.equal(badge(input), 3);
  assert.equal(activeTabCount(input), 3);

  // A failed prepare that no retry superseded is a card, so it counts; filters apply to both.
  const withSolo = { ...input, runs: [...input.runs, solo] };
  assert.deepEqual(
    [filterRunList(withSolo).length, badge(withSolo), activeTabCount(withSolo)],
    [4, 4, 4],
  );
  const onlySolo = { ...withSolo, globalFilters: { projects: ['project-b'], machines: [] } };
  assert.deepEqual([badge(onlySolo), activeTabCount(onlySolo)], [1, 1]);

  // `Showing X of Y` counts the same cards, from held rows and from version-list projections.
  const showing = (view: FilterRunListInput, unfolded?: ReadonlySet<string>) => {
    const partition = partitionFilteredRunList(view);
    const held = shownRunCounts(undefined, view, partition, unfolded);
    const projected = shownRunCounts(
      view.runs.map((row) => runListProjection(row as Run)),
      view,
      partition,
      unfolded,
    );
    assert.deepEqual(projected, held);
    return `${held.filtered} of ${held.total}`;
  };
  assert.equal(showing(input), '3 of 3');
  assert.equal(showing(withSolo), '4 of 4');
  assert.equal(showing(input, new Set(['project-a::fam-trials'])), '6 of 6');
  assert.equal(showing({ ...input, manageMode: true }), '6 of 6');
  assert.equal(showing({ ...input, selectedRunId: 'trial-1-r1' }), '4 of 4');
  assert.equal(showing({ ...input, searchQuery: 'trial 2' }), '2 of 6');
  assert.equal(showing({ ...input, tab: 'all', statusFilter: 'failed' }), '3 of 6');
  // A run the view does not hold still counts.
  const unheld = [...input.runs, run('unheld', { status: 'monitoring' })].map(runListProjection);
  assert.deepEqual(shownRunCounts(unheld, input, partitionFilteredRunList(input)), {
    total: 4,
    filtered: 4,
  });

  // Manage mode lists the collapsed cards and counts them; opening a hidden one moves no count.
  const managed = { ...input, manageMode: true };
  assert.deepEqual([filterRunList(managed).length, activeTabCount(managed)], [6, 6]);
  const selected = { ...input, selectedRunId: 'trial-1-r1' };
  assert.deepEqual([filterRunList(selected).length, activeTabCount(selected)], [4, 3]);

  // Search and the failed status still list superseded runs; local filters never move the count.
  const searched = { ...input, searchQuery: 'trial 2' };
  assert.deepEqual(
    filterRunList(searched).map((item) => item.id),
    ['trial-2-r1b', 'trial-2-r1'],
  );
  const failed = { ...input, tab: 'all' as const, statusFilter: 'failed' as const };
  assert.equal(filterRunList(failed).length, 3);
  assert.deepEqual([activeTabCount(searched), activeTabCount(failed)], [3, 3]);
});

test('RUN_INVENTORY_COLUMNS exposes Created sort column alongside Updated and widens Runner / model', async () => {
  const { RUN_INVENTORY_COLUMNS, RUN_INVENTORY_SORT_KEYS } =
    await import('./run-list-inventory.js');

  assert.ok(RUN_INVENTORY_SORT_KEYS.includes('created'));
  const createdCol = RUN_INVENTORY_COLUMNS.find((col) => col.key === 'created');
  const updatedCol = RUN_INVENTORY_COLUMNS.find((col) => col.key === 'updated');
  const runnerCol = RUN_INVENTORY_COLUMNS.find((col) => col.key === 'runner');
  assert.deepEqual(createdCol, {
    key: 'created',
    label: 'Created',
    width: '86px',
    testId: 'runs-sort-created',
  });
  assert.ok(updatedCol, 'updated column should remain present');
  assert.equal(
    RUN_INVENTORY_COLUMNS.indexOf(createdCol!) + 1,
    RUN_INVENTORY_COLUMNS.indexOf(updatedCol!),
  );
  assert.equal(runnerCol?.width, 'minmax(170px, 220px)');
});

test('failed prepare attempt stays visible in Active after its retry finishes monitoring -> done and collapses in All', () => {
  const failedPrep = run('prep-fail', {
    familyId: 'fam-finish',
    status: 'failed',
    createdAt: '2026-12-10T10:00:00.000Z',
    steps: [
      { name: 'prepare', status: 'failed' },
      { name: 'dispatch', status: 'pending' },
    ],
  });
  const activeRetry = run('retry-run', {
    familyId: 'fam-finish',
    status: 'monitoring',
    createdAt: '2026-12-10T10:05:00.000Z',
    steps: [
      { name: 'prepare', status: 'done' },
      { name: 'monitor', status: 'running' },
    ],
  });
  const base = {
    familyFilter: '',
    familyRuns: null,
    tagFilter: '',
    tagRuns: null,
    globalFilters: { projects: [], machines: [] },
    slotMachines: new Map<string, string>(),
    statusFilter: 'all' as const,
    flowFilter: '' as const,
    laneFilter: '' as const,
    searchQuery: '',
    sortBy: 'newest' as const,
  };

  // While retry is monitoring in Active, failed prepare collapses under its passing family.
  const whileMonitoring = partitionFilteredRunList({
    ...base,
    tab: 'active',
    runs: [activeRetry, failedPrep],
  });
  assert.deepEqual(
    whileMonitoring.visible.map((r) => r.id),
    ['retry-run'],
  );
  assert.deepEqual(
    (whileMonitoring.collapsedByFamily.get(runFamilyKey(activeRetry)) ?? []).map((r) => r.id),
    ['prep-fail'],
  );
  assert.equal(
    shouldShowRunFamilyGroups(
      orderFamilyGroupsByRunList(whileMonitoring.visible),
      whileMonitoring.collapsedByFamily,
      '',
      '',
    ),
    true,
  );

  // Once retry transitions monitoring -> done and leaves Active, failed prepare stays visible
  // in Active (never disappearing into an empty "No active runs" view) and collapses in All.
  const doneRetry = {
    ...activeRetry,
    status: 'done' as const,
    steps: [
      { name: 'prepare', status: 'done' as const },
      { name: 'monitor', status: 'done' as const },
    ],
  };
  const activeAfterDone = partitionFilteredRunList({
    ...base,
    tab: 'active',
    runs: [doneRetry, failedPrep],
  });
  assert.deepEqual(
    activeAfterDone.visible.map((r) => r.id),
    ['prep-fail'],
  );
  assert.equal(activeAfterDone.collapsedByFamily.size, 0);
  // Single uncollapsed run stays a flat list (does not force family-grouped mode).
  assert.equal(
    shouldShowRunFamilyGroups(
      orderFamilyGroupsByRunList(activeAfterDone.visible),
      activeAfterDone.collapsedByFamily,
      '',
      '',
    ),
    false,
  );

  const allAfterDone = partitionFilteredRunList({
    ...base,
    tab: 'all',
    runs: [doneRetry, failedPrep],
  });
  assert.deepEqual(
    allAfterDone.visible.map((r) => r.id),
    ['retry-run'],
  );
  assert.deepEqual(
    (allAfterDone.collapsedByFamily.get(runFamilyKey(doneRetry)) ?? []).map((r) => r.id),
    ['prep-fail'],
  );
});

test('runStatusTooltip explains reconciling while preserving other status titles', async () => {
  const { RECONCILING_STATUS_TOOLTIP, runStatusTooltip } =
    await import('./run-display-primitives.js');
  assert.equal(runStatusTooltip({ status: 'reconciling' }), RECONCILING_STATUS_TOOLTIP);
  assert.equal(
    runStatusTooltip({ status: 'reconciling' }),
    'Gateway is verifying live worker progress or settling an unresolved step before resuming monitoring',
  );
  assert.equal(runStatusTooltip({ status: 'monitoring' }), 'monitoring');
  assert.equal(runStatusTooltip({ status: 'monitoring' }, undefined), undefined);
  assert.equal(
    runStatusTooltip({
      status: 'reconciling',
      decisions: [{ type: 'engine_review_posting', resolvedAt: undefined }],
    }),
    'Waiting for posting decision',
  );
});

test('run progress: a run queued for a busy slot names the slot and never goes stale', () => {
  const queued = summarize(
    run('queued', {
      status: 'slot-finding',
      steps: [{ name: 'find-slot', status: 'running', startedAt: '2026-05-14T00:10:00.000Z' }],
      decisions: [
        {
          id: 'd1',
          type: 'engine_no_suitable_slot',
          title: 'Waiting',
          description: '',
          createdAt: '2026-05-14T00:10:00.000Z',
          actions: [{ id: 'pick', label: 'Use selected slot', style: 'primary' }],
          payload: {
            kind: 'slot_picker',
            project: 'project-a',
            candidates: [],
            reason: 'no_free_slots',
            queue: { slots: [{ slotId: 'q-1' }], total: 1 },
          },
        },
      ],
    }),
    Date.parse('2026-05-14T05:00:00.000Z'),
  );
  assert.equal(queued.kind, 'step');
  assert.equal(queued.text, 'Queued: waiting for q-1');
});
