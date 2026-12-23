import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { groupRunsByFamily, type Run } from '@farmslot/protocol';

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

function createRunListView<T extends object>(
  RunListCtor: { prototype: T },
  overrides: Record<string, unknown> = {},
) {
  const view: T = Object.create(RunListCtor.prototype);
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

test('runs filters render as a 3-way view switch, lane pills, quick tags and Clear filters', async (t) => {
  installFakeGateway(t);
  const { RunList } = await import('./run-list.js');
  const evalRun = makeRun('eval-1', {
    lane: 'comparison',
    status: 'done',
    tags: ['bench'],
    createdAt: '2026-12-10T10:00:00.000Z',
    updatedAt: '2026-12-10T10:00:00.000Z',
  });
  const productRun = makeRun('product-1', { status: 'done', tags: ['perps'] });
  const runs = [evalRun, productRun];

  const activeHtml = litText(createRunListView(RunList, { runs, tab: 'active' }).render());
  assert.match(activeHtml, /data-testid="runs-view-active"[^>]*>\s*Running \(0\)/);
  assert.match(activeHtml, /data-testid="runs-view-failed"[^>]*>\s*Failed \(0\)/);
  assert.match(activeHtml, /data-testid="runs-view-all"[^>]*>\s*All\s*</);
  assert.doesNotMatch(activeHtml, />\s*History\s*</);
  for (const lane of ['all', 'product', 'comparison', 'production', 'validation'])
    assert.match(activeHtml, new RegExp(`data-testid="runs-lane-${lane}"`));
  assert.doesNotMatch(activeHtml, /data-testid="runs-status-/);
  assert.doesNotMatch(activeHtml, /runs-clear-filters/);
  assert.match(activeHtml, /data-tag="?bench[\s\S]*data-tag="?perps/);

  const allHtml = litText(createRunListView(RunList, { runs, tab: 'all' }).render());
  assert.match(allHtml, /data-testid="runs-status-failed"/);

  const historyHtml = litText(
    createRunListView(RunList, {
      runs,
      tab: 'history',
      laneFilter: 'validation',
      tagFilter: 'perps',
    }).render(),
  );
  assert.match(historyHtml, /class="tab active"[^>]*data-testid="runs-view-all"/);
  assert.match(historyHtml, /Finished only ×/);
  assert.match(historyHtml, /class="pill active"[^>]*data-testid="runs-lane-validation"/);
  assert.doesNotMatch(historyHtml, /Lane Validation ×/);
  assert.match(historyHtml, /data-tag="?perps[^>]*>\s*perps ×/);
  assert.match(historyHtml, /runs-clear-filters/);

  // The Tags row keeps its place with no tags, so a first tag does not shift the table.
  const untaggedHtml = litText(
    createRunListView(RunList, {
      runs: [makeRun('plain-1', { status: 'done' })],
      tab: 'all',
    }).render(),
  );
  assert.match(untaggedHtml, /data-testid="runs-quick-tags"[\s\S]*Tags:[\s\S]*disabled[^>]*>None</);
});

test('the family header offers the hidden failed prepares right after its run count', async (t) => {
  installFakeGateway(t);
  const { RunList } = await import('./run-list.js');
  const prepare = (status: 'done' | 'failed') => [{ name: 'prepare', status }] as Run['steps'];
  const runs = [
    makeRun('retry', { familyId: 'trials', steps: prepare('done') }),
    makeRun('first', {
      familyId: 'trials',
      status: 'failed',
      createdAt: '2026-11-05T09:00:00.000Z',
      steps: prepare('failed'),
    }),
  ];
  const active = litText(createRunListView(RunList, { runs }).render());
  assert.match(active, /data-testid="runs-view-active"[^>]*>\s*Running \(1\)/);
  const [group] = groupRunsByFamily([runs[0]!]);
  // A private method of the element, reached by name so the header renders on its own.
  const view = createRunListView(RunList, { runs });
  const familyHeader = (collapsed: readonly Run[]) =>
    litText(Reflect.apply(Reflect.get(view, 'renderFamilyGroup'), view, [group, false, collapsed]));
  const toggle = 'data-testid="runs-superseded-prepare-toggle"';
  assert.match(familyHeader([runs[1]!]), new RegExp(`<span>1 run</span>\\s*<button[^>]*${toggle}`));
  assert.ok(!familyHeader([]).includes(toggle));

  const managed = litText(createRunListView(RunList, { runs, manageMode: true }).render());
  assert.match(managed, /data-testid="runs-view-failed"[^>]*>\s*Failed \(1\)/);
  assert.match(managed, /data-testid="runs-view-active"[^>]*>\s*Running \(1\)/);
});
