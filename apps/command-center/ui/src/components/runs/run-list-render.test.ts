import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { Run } from '@farmslot/protocol';

import 'lit';

import { installFakeGateway } from '../../testing/fake-gateway.js';
import { litText } from '../../testing/lit-text.js';

mock.module('../diff-viewer/diff-review.js', { namedExports: {} });
mock.module('../diff-viewer/code-viewer.js', { namedExports: {} });
mock.module('../terminal/terminal-view.js', { namedExports: {} });

function makeRun(id: string, overrides: Partial<Run> = {}): Run {
  return {
    id,
    familyId: `family-${id}`,
    parentRunId: null,
    lane: 'production',
    flowType: 'fix-bug',
    status: 'monitoring',
    project: 'audiolab-farm',
    ticketOrPr: `PR-${id}`,
    slotId: 'macwork-al-1',
    branch: null,
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, runner: 'codex', model: 'gpt-5' },
    summary: `Summary for ${id}`,
    createdAt: '2026-11-05T10:00:00.000Z',
    updatedAt: '2026-11-05T10:05:00.000Z',
    ...overrides,
  };
}

function createRunListView(
  RunListCtor: { prototype: object },
  overrides: Record<string, unknown> = {},
) {
  const view = Object.create(RunListCtor.prototype) as {
    render(): unknown;
  };
  Object.assign(view, {
    requestUpdate() {},
    runs: [makeRun('1')],
    runsObservation: { status: 'ready', data: { runs: [makeRun('1')], totalCount: 1 } },
    prs: [],
    runFamilySummaries: [],
    queueItems: [],
    manageMode: false,
    tab: 'active',
    statusFilter: 'all',
    flowFilter: '',
    laneFilter: '',
    familyFilter: '',
    tagFilter: '',
    tagRuns: null,
    familyRuns: null,
    sortBy: 'newest',
    searchQuery: '',
    globalFilters: { projects: [], machines: [] },
    fleet: null,
    selectedIds: new Set<string>(),
    selectedRunId: '',
    narrowViewport: false,
    cleanupPreview: null,
    actionInProgress: false,
    archiveErrors: new Map<string, string>(),
    hydrating: false,
    bootstrapFailed: false,
    taskProgressByRun: new Map(),
    taskProgressErrorsByRun: new Map(),
    progressQueries: new Map(),
    tagQuery: { state: { status: 'ready' } },
    familyQuery: { state: { status: 'ready' } },
    ...overrides,
  });
  return view;
}

test('runs page omits the project analytics summary strip and renders the runs table directly under filters', async (t) => {
  installFakeGateway(t);
  const { updateRuns } = await import('../../state.js');
  const { RunList } = await import('./run-list.js');

  const activeRun = makeRun('active-1', { status: 'monitoring' });
  const doneRun = makeRun('done-1', { status: 'done' });
  updateRuns([activeRun, doneRun], {
    summaryMeta: {
      totalCount: 2,
      summaryRunCount: 2,
      isTruncated: false,
      scope: 'returned-runs',
    },
    familySummaries: [],
    projectAnalytics: [
      {
        project: 'audiolab-farm',
        familyCount: 2,
        runCount: 2,
        activeFamilyCount: 1,
        completedFamilyCount: 1,
        eligibleFamilyCount: 1,
        blockedFamilyCount: 0,
        unknownFamilyCount: 0,
        latestRunAt: '2026-11-05T10:05:00.000Z',
      },
    ],
  });

  const activeView = createRunListView(RunList, {
    runs: [activeRun, doneRun],
    tab: 'active',
  });
  const activeHtml = litText(activeView.render());

  assert.doesNotMatch(activeHtml, /analytics-strip|analytics-card|analytics-note/);
  assert.doesNotMatch(activeHtml, /Analytics summarize|Run analytics unavailable/);
  assert.doesNotMatch(activeHtml, /active families|complete families|eligible families/);

  const searchIdx = activeHtml.indexOf('class="search-row"');
  const layoutIdx = activeHtml.indexOf('data-testid=runs-inventory-layout');
  const tableIdx = activeHtml.indexOf('class="work-inventory-table"');
  assert.ok(searchIdx >= 0, 'search row should render');
  assert.ok(layoutIdx > searchIdx, 'inventory layout should follow search row');
  assert.ok(tableIdx > layoutIdx, 'inventory table should render inside inventory layout');
  const betweenSearchAndLayout = activeHtml.slice(searchIdx, layoutIdx);
  assert.doesNotMatch(betweenSearchAndLayout, /analytics/i);

  const historyView = createRunListView(RunList, {
    runs: [activeRun, doneRun],
    tab: 'history',
  });
  const historyHtml = litText(historyView.render());

  assert.doesNotMatch(historyHtml, /analytics-strip|analytics-card|analytics-note/);
  assert.doesNotMatch(historyHtml, /Analytics summarize|Run analytics unavailable/);

  const filterBarIdx = historyHtml.indexOf('class="filter-bar"');
  const historyLayoutIdx = historyHtml.indexOf('data-testid=runs-inventory-layout');
  assert.ok(filterBarIdx > historyHtml.indexOf('class="search-row"'), 'status filter bar renders');
  assert.ok(
    historyLayoutIdx > filterBarIdx,
    'inventory layout renders directly under status filter bar',
  );
  const betweenFilterAndLayout = historyHtml.slice(filterBarIdx, historyLayoutIdx);
  assert.doesNotMatch(betweenFilterAndLayout, /analytics/i);
});
