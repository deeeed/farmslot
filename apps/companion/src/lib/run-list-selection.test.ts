import assert from 'node:assert/strict';
import test from 'node:test';

import type { RunListRow } from '@farmslot/protocol';

import { type CompanionRunListQuery, selectCompanionRunList } from './run-list-selection';

function row(id: string, overrides: Partial<RunListRow> = {}): RunListRow {
  return {
    id,
    familyId: id,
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
    metrics: { nudgeCount: 0, runner: null, model: null },
    createdAt: '2026-11-25T00:00:00.000Z',
    updatedAt: '2026-11-25T00:00:00.000Z',
    ...overrides,
  };
}

const query: CompanionRunListQuery = { scope: 'all', flow: '', lane: '', sort: 'newest' };

test('the Runs tab lists every lane by date, as Command Center does', () => {
  const runs = [
    row('eval-new', { lane: 'comparison', variant: 'glm-c3b' }),
    row('product', { createdAt: '2026-11-24T00:00:00.000Z' }),
    row('eval-old', { lane: 'comparison', createdAt: '2026-11-23T00:00:00.000Z' }),
  ];
  assert.deepEqual(
    selectCompanionRunList(runs, query).map((run) => run.id),
    ['eval-new', 'product', 'eval-old'],
  );
  assert.deepEqual(
    selectCompanionRunList(runs, { ...query, sort: 'oldest' }).map((run) => run.id),
    ['eval-old', 'product', 'eval-new'],
  );
  assert.deepEqual(
    selectCompanionRunList(runs, { ...query, lane: 'product' }).map((run) => run.id),
    ['product'],
  );
});

test('a shared link keeps its finished-only view and its column order', () => {
  const runs = [
    row('live', { project: 'b' }),
    row('done-b', { project: 'b', status: 'done', createdAt: '2026-11-24T00:00:00.000Z' }),
    row('done-a', { project: 'a', status: 'failed', createdAt: '2026-11-23T00:00:00.000Z' }),
  ];
  const list = (change: Partial<CompanionRunListQuery>) =>
    selectCompanionRunList(runs, { ...query, ...change }).map((run) => run.id);
  assert.deepEqual(list({ scope: 'history' }), ['done-b', 'done-a']);
  assert.deepEqual(list({ sort: 'project' }), ['done-a', 'live', 'done-b']);
  assert.deepEqual(list({ sort: 'project-desc' }), ['live', 'done-b', 'done-a']);
  assert.deepEqual(list({ sort: 'ref-desc' }), ['live', 'done-b', 'done-a']);
});

test('selectCompanionRunList collapses superseded failed prepare attempts and bypasses on status=failed or search', () => {
  const superseded = row('prep-fail', {
    familyId: 'fam-1',
    status: 'failed',
    summary: 'Prepare timed out',
    createdAt: '2026-11-25T00:00:00.000Z',
    steps: [
      { name: 'prepare', status: 'failed' },
      { name: 'dispatch', status: 'pending' },
    ],
  });
  const recovered = row('recovered', {
    familyId: 'fam-1',
    status: 'done',
    createdAt: '2026-11-25T00:05:00.000Z',
    steps: [{ name: 'prepare', status: 'done' }],
  });
  const standalone = row('solo-prep-fail', {
    familyId: 'fam-solo',
    status: 'failed',
    createdAt: '2026-11-25T00:00:00.000Z',
    steps: [{ name: 'prepare', status: 'failed' }],
  });
  const postPrepareFail = row('dispatch-fail', {
    familyId: 'fam-1',
    status: 'failed',
    createdAt: '2026-11-25T00:02:00.000Z',
    steps: [
      { name: 'prepare', status: 'done' },
      { name: 'dispatch', status: 'failed' },
    ],
  });
  const runs = [recovered, postPrepareFail, superseded, standalone];

  // Active and All collapse superseded prep-fail while keeping standalone & post-prepare failures.
  assert.deepEqual(
    selectCompanionRunList(runs, { ...query, scope: 'active' }).map((run) => run.id),
    ['dispatch-fail', 'solo-prep-fail'],
  );
  assert.deepEqual(
    selectCompanionRunList(runs, { ...query, scope: 'all' }).map((run) => run.id),
    ['recovered', 'dispatch-fail', 'solo-prep-fail'],
  );

  // Bypass: status === 'failed'
  assert.deepEqual(
    selectCompanionRunList(runs, { ...query, scope: 'all', status: 'failed' }).map((run) => run.id),
    ['dispatch-fail', 'prep-fail', 'solo-prep-fail'],
  );

  // Bypass: non-empty search
  assert.deepEqual(
    selectCompanionRunList(runs, { ...query, scope: 'active', search: 'timed out' }).map(
      (run) => run.id,
    ),
    ['prep-fail'],
  );

  // Bypass: includeSupersededPrepare (used by Companion downstream search filter)
  assert.deepEqual(
    selectCompanionRunList(runs, {
      ...query,
      scope: 'active',
      includeSupersededPrepare: true,
    }).map((run) => run.id),
    ['dispatch-fail', 'prep-fail', 'solo-prep-fail'],
  );

  // When the only passing sibling transitions monitoring -> done and leaves Active, the unarchived
  // failed prepare attempt remains visible in Active and collapses in All.
  const onlyDoneFamily = [recovered, superseded];
  assert.deepEqual(
    selectCompanionRunList(onlyDoneFamily, { ...query, scope: 'active' }).map((run) => run.id),
    ['prep-fail'],
  );
  assert.deepEqual(
    selectCompanionRunList(onlyDoneFamily, { ...query, scope: 'all' }).map((run) => run.id),
    ['recovered'],
  );
});

test('a family or outcome from a Command Center link narrows the list', () => {
  const runs = [
    row('root', { status: 'done' }),
    row('child', { status: 'failed', familyId: 'root' }),
    row('other', { status: 'failed' }),
  ];
  const ids = (more: Partial<CompanionRunListQuery>, listed = runs) =>
    selectCompanionRunList(listed, { ...query, ...more }).map((run) => run.id);
  assert.deepEqual(ids({ family: 'root' }), ['root', 'child']);
  assert.deepEqual(ids({ status: 'failed' }), ['child', 'other']);
  assert.deepEqual(ids({ family: 'root', status: 'failed' }), ['child']);
  // Active keeps every run it lists, whatever outcome is chosen.
  const live = row('live', { status: 'monitoring' });
  assert.deepEqual(ids({ scope: 'active', status: 'failed' }, [...runs, live]), [
    'child',
    'other',
    'live',
  ]);
  assert.deepEqual(ids({ family: '', status: '' }), ['root', 'child', 'other']);
});
