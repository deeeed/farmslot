import assert from 'node:assert/strict';
import test from 'node:test';

import type { RunFamilyGroup, RunListRow } from '@farmslot/protocol';

import { selectCompanionRunList } from '../../lib/run-list-selection';

import {
  buildRunsListRows,
  deriveRunsEmptyState,
  deriveRunsSyncMessage,
  familyRetrospectiveLabel,
  formatFamilyMeta,
  formatRunPositionLabel,
  formatRunsScopeSummary,
  selectRecentFamilyShortcuts,
  shortFamilyId,
} from './runs-list-model';

function makeRun(id: string, overrides: Partial<RunListRow> = {}): RunListRow {
  return {
    id,
    familyId: id,
    parentRunId: null,
    lane: 'production',
    project: 'farmslot',
    ticketOrPr: `PR-${id}`,
    flowType: 'dev',
    status: 'monitoring',
    slotId: null,
    branch: null,
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, runner: null, model: null },
    createdAt: '2026-12-06T12:00:00Z',
    updatedAt: '2026-12-06T12:00:00Z',
    ...overrides,
  };
}

function makeGroup(overrides: Partial<RunFamilyGroup> = {}): RunFamilyGroup {
  const representativeRun = overrides.representativeRun ?? makeRun('fam-1');
  return {
    familyId: representativeRun.familyId,
    project: representativeRun.project,
    familyRootTicketOrPr: representativeRun.ticketOrPr,
    rootRun: representativeRun,
    representativeRun,
    familySummary: '',
    runs: [representativeRun],
    latestCreatedAt: representativeRun.createdAt,
    activeCount: 0,
    comparisonCount: 0,
    retrospectiveCount: 0,
    pendingRetrospectiveCount: 0,
    variants: [],
    ...overrides,
  };
}

test('shortFamilyId truncates IDs longer than 8 characters without ellipsis', () => {
  assert.equal(shortFamilyId('12345678'), '12345678');
  assert.equal(shortFamilyId('1234567890abcdef'), '12345678');
});

test('familyRetrospectiveLabel prefers pending count over recorded count', () => {
  assert.equal(familyRetrospectiveLabel(makeGroup()), null);
  assert.equal(familyRetrospectiveLabel(makeGroup({ retrospectiveCount: 2 })), '2 retro');
  assert.equal(
    familyRetrospectiveLabel(
      makeGroup({
        pendingRetrospectiveCount: 1,
        retrospectiveCount: 3,
      }),
    ),
    '1 retro pending',
  );
});

test('formatFamilyMeta formats all active metadata segments', () => {
  const group = makeGroup({
    activeCount: 2,
    comparisonCount: 1,
    pendingRetrospectiveCount: 1,
    retrospectiveCount: 3,
    variants: ['ios', 'android'],
    latestCreatedAt: '2026-12-06T12:00:00Z',
  });
  assert.equal(
    formatFamilyMeta(group, '5m ago'),
    'Runs below share this family · 2 active · 1 comparison · 1 pending retro · variants ios, android · 5m ago',
  );

  const recordedOnly = makeGroup({
    retrospectiveCount: 2,
    latestCreatedAt: '',
  });
  assert.equal(
    formatFamilyMeta(recordedOnly, ''),
    'Runs below share this family · 2 retro recorded',
  );
});

test('formatRunPositionLabel distinguishes singleton, root, and child runs', () => {
  assert.equal(formatRunPositionLabel(0, 1, true), 'Only run');
  assert.equal(formatRunPositionLabel(0, 3, true), 'Root run');
  assert.equal(formatRunPositionLabel(1, 3, false), 'Child run 2/3');
});

test('buildRunsListRows inserts family headers only for multi-run families', () => {
  const singleton = makeRun('single-1');
  const root = makeRun('fam-root', { familyId: 'fam-root', parentRunId: null });
  const child = makeRun('fam-child', { familyId: 'fam-root', parentRunId: 'fam-root' });

  const rows = buildRunsListRows([singleton, root, child]);
  const familyRows = rows.filter((r) => r.kind === 'family');
  assert.equal(familyRows.length, 1);
  assert.equal(familyRows[0]?.kind === 'family' ? familyRows[0].familyCount : -1, 1);
  assert.equal(familyRows[0]?.kind === 'family' ? familyRows[0].familyIndex : -1, 0);

  const runRows = rows.filter((r) => r.kind === 'run');
  assert.equal(runRows.length, 3);
  const childRow = runRows.find((r) => r.kind === 'run' && r.run.id === 'fam-child');
  assert.ok(childRow && childRow.kind === 'run');
  assert.equal(childRow.isFamilyRoot, false);
  assert.equal(childRow.familyRunCount, 2);
});

test('selectRecentFamilyShortcuts respects product lane filtering', () => {
  const prod = makeRun('p1', { lane: 'production' });
  const evalRun = makeRun('e1', { lane: 'comparison' });

  const productOnly = selectRecentFamilyShortcuts([prod, evalRun], 'product');
  assert.deepEqual(
    productOnly.map((g) => g.familyId),
    ['p1'],
  );

  const all = selectRecentFamilyShortcuts([prod, evalRun], '');
  assert.equal(all.length, 2);
});

test('grouped Runs rows and family shortcuts list a recent eval family above an older product one', () => {
  const evalRun = makeRun('e1', { lane: 'comparison', createdAt: '2026-12-07T12:00:00Z' });
  const prod = makeRun('p1', { createdAt: '2026-12-06T12:00:00Z' });
  assert.deepEqual(
    buildRunsListRows([evalRun, prod]).map((row) => (row.kind === 'run' ? row.run.id : row.kind)),
    ['e1', 'p1'],
  );
  assert.deepEqual(
    selectRecentFamilyShortcuts([evalRun, prod], '').map((group) => group.familyId),
    ['e1', 'p1'],
  );
});

test('grouped Runs rows keep the selected Oldest and Duration order across families', () => {
  const prod = makeRun('p1', {
    createdAt: '2026-12-06T12:00:00Z',
    metrics: { nudgeCount: 0, runner: null, model: null, durationMs: 1_000 },
  });
  const evalRun = makeRun('e1', {
    lane: 'comparison',
    createdAt: '2026-12-07T12:00:00Z',
    metrics: { nudgeCount: 0, runner: null, model: null, durationMs: 5_000 },
  });
  const rowIds = (sort: 'oldest' | 'duration') =>
    buildRunsListRows(
      selectCompanionRunList([evalRun, prod], { scope: 'all', flow: '', lane: '', sort }),
    ).map((row) => (row.kind === 'run' ? row.run.id : row.kind));
  assert.deepEqual(rowIds('oldest'), ['p1', 'e1']);
  assert.deepEqual(rowIds('duration'), ['e1', 'p1']);
  // Duration with the longer run in the older family keeps that family first.
  const longProd = { ...prod, metrics: { ...prod.metrics, durationMs: 9_000 } };
  assert.deepEqual(
    buildRunsListRows(
      selectCompanionRunList([evalRun, longProd], {
        scope: 'all',
        flow: '',
        lane: '',
        sort: 'duration',
      }),
    ).map((row) => (row.kind === 'run' ? row.run.id : row.kind)),
    ['p1', 'e1'],
  );
});

test('formatRunsScopeSummary handles singular, plural, filter, and search suffixes', () => {
  const scoped = (active: number, total: number) =>
    Array.from({ length: total }, (_, index) =>
      makeRun(`run-${index}`, { status: index < active ? 'monitoring' : 'done' }),
    );
  assert.equal(
    formatRunsScopeSummary({
      runs: scoped(1, 5),
      hasFilters: false,
      hasSearchQuery: false,
      runFilterCount: 0,
      shownCount: 1,
    }),
    '1 active package · 5 total',
  );
  assert.equal(
    formatRunsScopeSummary({
      runs: scoped(3, 10),
      hasFilters: true,
      hasSearchQuery: true,
      runFilterCount: 0,
      shownCount: 2,
    }),
    '3 active packages · 10 total · filtered · 2 shown',
  );
});

test('the active package count leaves out failed prepares collapsed behind a newer retry', () => {
  const trial = (index: number, retry: boolean) =>
    makeRun(`trial-${index}-${retry ? 'r1b' : 'r1'}`, {
      familyId: 'trials',
      status: retry ? 'monitoring' : 'failed',
      createdAt: `2026-12-06T1${retry ? 1 : 0}:0${index}:00Z`,
      steps: [{ name: 'prepare', status: retry ? 'done' : 'failed' }],
    });
  const runs = [1, 2, 3].flatMap((index) => [trial(index, true), trial(index, false)]);
  const summary = (scope: RunListRow[]) =>
    formatRunsScopeSummary({
      runs: scope,
      hasFilters: false,
      hasSearchQuery: false,
      runFilterCount: 0,
      shownCount: 3,
    });
  const rows = selectCompanionRunList(runs, {
    scope: 'active',
    flow: '',
    lane: '',
    sort: 'newest',
  });
  assert.equal(rows.length, 3);
  assert.equal(summary(runs), '3 active packages · 6 total');
  // A failed prepare no retry superseded is still a row, so it counts.
  const alone = makeRun('alone', {
    status: 'failed',
    steps: [{ name: 'prepare', status: 'failed' }],
  });
  assert.equal(summary([...runs, alone]), '4 active packages · 7 total');
});

test('deriveRunsSyncMessage prioritizes historyLoading over activeLoading', () => {
  assert.equal(deriveRunsSyncMessage(true, true), 'Downloading run history…');
  assert.equal(deriveRunsSyncMessage(false, true), 'Downloading active runs…');
  assert.equal(deriveRunsSyncMessage(false, false), null);
});

test('deriveRunsEmptyState preserves exact precedence across all empty states', () => {
  const base = {
    connected: true,
    runsSyncMessage: null,
    hasSearchQuery: false,
    hasFilters: false,
    showAllRuns: false,
    filteredRunsCount: 0,
    lastSyncError: null,
  };

  assert.deepEqual(deriveRunsEmptyState({ ...base, runsSyncMessage: 'Downloading active runs…' }), {
    kind: 'syncing',
    message: 'Downloading active runs…',
  });
  assert.deepEqual(deriveRunsEmptyState({ ...base, hasSearchQuery: true }), {
    kind: 'search-empty',
  });
  assert.deepEqual(deriveRunsEmptyState({ ...base, hasFilters: true, showAllRuns: true }), {
    kind: 'filter-empty',
    message: 'No runs match the active filters.',
  });
  assert.deepEqual(deriveRunsEmptyState({ ...base, filteredRunsCount: 4 }), {
    kind: 'no-active-with-recent',
  });
  assert.deepEqual(deriveRunsEmptyState({ ...base, lastSyncError: 'Gateway offline' }), {
    kind: 'sync-error',
    message: 'Gateway offline',
  });
  assert.deepEqual(deriveRunsEmptyState(base), {
    kind: 'default-empty',
    message: 'No active runs',
  });
  assert.deepEqual(deriveRunsEmptyState({ ...base, connected: false }), {
    kind: 'default-empty',
    message: '',
  });
});
