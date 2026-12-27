import assert from 'node:assert/strict';
import test from 'node:test';

import { type PendingDecision, type RunListRow, selectRunList } from '@farmslot/protocol';

import { filterDecisionsByQuery, filterRunsByQuery } from './list-search-filter';

function makeRun(overrides: Partial<RunListRow>): RunListRow {
  return {
    id: 'run-1',
    familyId: 'fam-1',
    lane: 'production',
    project: 'farmslot',
    flowType: 'dev',
    ticketOrPr: 'PR #101',
    slotId: 'slot-1',
    branch: 'feat/demo',
    taskFile: null,
    status: 'monitoring',
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, model: 'sonnet', runner: 'claude' },
    ...overrides,
  };
}

function makeDecision(overrides: Partial<PendingDecision>): PendingDecision {
  return {
    id: 'dec-1',
    type: 'review_posting',
    slotId: null,
    title: 'Review layout update',
    description: 'Verify spacing on header',
    createdAt: '2026-12-01T10:00:00.000Z',
    actions: [],
    context: {},
    ...overrides,
  };
}

test('filterRunsByQuery finds an eval run by its source and arm', () => {
  const evalRow = makeRun({
    id: 'run-eval',
    lane: 'comparison',
    ticketOrPr: 'EVAL-0123456789AB',
    engineState: {
      evalExperiment: {
        display: {
          caseId: 'mobile-40348',
          caseLabel: 'acme/mobile#40348',
          sourceKind: 'merged-pr',
          sourceTitle: 'feat: add Tron to the carousel',
          jiraKey: 'ASSETS-4452',
          armLibraries: ['core', 'social-ai'],
          blind: true,
          taskSummary: 'Show Tron under Explore.',
        },
      },
    },
  });
  const runs = [makeRun({}), evalRow];
  for (const query of ['#40348', 'Tron', 'assets-4452', 'social-ai', 'EVAL-0123'])
    assert.deepEqual(
      filterRunsByQuery(runs, query).map((run) => run.id),
      ['run-eval'],
      query,
    );
});

test('filterRunsByQuery returns all runs on blank query and matches key fields case-insensitively', () => {
  const runs = [
    makeRun({
      id: 'run-alpha',
      ticketOrPr: 'TICKET-42',
      summary: 'Improve chart animation',
      branch: 'feat/chart-spring',
      slotId: 'slot-ios-1',
      project: 'companion',
      tags: ['ui', 'perf'],
    }),
    makeRun({
      id: 'run-beta',
      ticketOrPr: 'PR #99',
      summary: 'Fix gateway reconnect',
      branch: 'fix/ws-backoff',
      slotId: 'slot-srv-2',
      project: 'gateway',
    }),
  ];

  assert.equal(filterRunsByQuery(runs, '   ').length, 2);
  assert.deepEqual(
    filterRunsByQuery(runs, 'CHART-SPRING').map((r) => r.id),
    ['run-alpha'],
  );
  assert.deepEqual(
    filterRunsByQuery(runs, 'slot-srv-2').map((r) => r.id),
    ['run-beta'],
  );
  assert.deepEqual(
    filterRunsByQuery(runs, 'perf').map((r) => r.id),
    ['run-alpha'],
  );
  assert.deepEqual(
    filterRunsByQuery(runs, 'run-beta').map((r) => r.id),
    ['run-beta'],
  );
  assert.deepEqual(filterRunsByQuery(runs, 'nonexistent'), []);

  // A link's search finds here what it finds in Command Center.
  const shared = [
    makeRun({ id: 'linked', linkedTicketRefs: ['MM-77'] }),
    makeRun({ id: 'closed', metrics: { ...runs[0]!.metrics, disposition: 'not_reproducible' } }),
  ];
  for (const [search, id] of [
    ['mm-77', 'linked'],
    ['not reproducible', 'closed'],
  ] as const) {
    const ids = selectRunList(shared, { scope: 'all', search }).map((run) => run.id);
    assert.deepEqual(ids, [id], search);
    assert.deepEqual(
      filterRunsByQuery(shared, search).map((run) => run.id),
      ids,
      search,
    );
  }
});

test('filterDecisionsByQuery matches title, description, ticket/PR, slot, and run ID', () => {
  const decisions = [
    makeDecision({
      id: 'dec-1',
      title: 'Approve PR #204',
      description: 'Checks green on iOS',
      slotId: 'worker-a',
      context: { ticketOrPr: 'PR #204', project: 'mobile', runId: 'run-204' },
    }),
    makeDecision({
      id: 'dec-2',
      title: 'Retrospective for backend migration',
      description: 'Database schema verified',
      slotId: 'worker-b',
      context: { ticketOrPr: 'ISSUE-88', project: 'api', runId: 'run-500' },
    }),
  ];

  assert.equal(filterDecisionsByQuery(decisions, '').length, 2);
  assert.deepEqual(
    filterDecisionsByQuery(decisions, 'pr #204').map((d) => d.id),
    ['dec-1'],
  );
  assert.deepEqual(
    filterDecisionsByQuery(decisions, 'worker-b').map((d) => d.id),
    ['dec-2'],
  );
  assert.deepEqual(
    filterDecisionsByQuery(decisions, 'run-500').map((d) => d.id),
    ['dec-2'],
  );
  assert.deepEqual(
    filterDecisionsByQuery(decisions, 'schema').map((d) => d.id),
    ['dec-2'],
  );
});
