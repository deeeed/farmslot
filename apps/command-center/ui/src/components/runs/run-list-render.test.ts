import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { Run } from '@farmslot/protocol';

import 'lit';

import { installFakeGateway } from '../../testing/fake-gateway.js';
import { litButtonClick, litText } from '../../testing/lit-text.js';

function expandRepeat(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(expandRepeat);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if ('_$litDirective$' in record && Array.isArray(record.values)) {
      const [items, second, third] = record.values;
      if (items && typeof (items as Iterable<unknown>)[Symbol.iterator] === 'function') {
        const templateFn = (typeof third === 'function' ? third : second) as
          | ((item: unknown, index: number) => unknown)
          | undefined;
        if (typeof templateFn === 'function') {
          return Array.from(items as Iterable<unknown>, (item, index) =>
            expandRepeat(templateFn(item, index)),
          );
        }
      }
      return record.values.map(expandRepeat);
    }
    if ('strings' in record && Array.isArray(record.values)) {
      return { strings: record.strings, values: record.values.map(expandRepeat) };
    }
  }
  return value;
}

const renderExpandedText = (tpl: unknown) => litText(expandRepeat(tpl));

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

test('runs filters render as a 2-way view switch, lane pills, quick tags and Clear filters', async (t) => {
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
  assert.match(activeHtml, /data-testid="runs-view-active"[^>]*>\s*Active \(0\)/);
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

test('superseded failed prepare attempts collapse behind a family disclosure toggle and honor bypasses', async (t) => {
  installFakeGateway(t);
  const { RunList } = await import('./run-list.js');

  const failedPrep = makeRun('prep-fail-1', {
    familyId: 'fam-prep',
    status: 'failed',
    summary: 'Prepare failed on stale lock',
    createdAt: '2026-12-10T10:00:00.000Z',
    steps: [
      { name: 'prepare', status: 'failed' },
      { name: 'dispatch', status: 'pending' },
    ],
  });
  const passingRetry = makeRun('pass-retry-1', {
    familyId: 'fam-prep',
    parentRunId: 'prep-fail-1',
    status: 'monitoring',
    summary: 'Retry running cleanly',
    createdAt: '2026-12-10T10:05:00.000Z',
    steps: [{ name: 'prepare', status: 'done' }],
  });
  const runs = [passingRetry, failedPrep];

  // Default collapsed view: passing row visible, failed prepare hidden behind inline toggle.
  const collapsedView = createRunListView(RunList, {
    runs,
    tab: 'active',
    expandedSupersededFamilies: new Set<string>(),
  }) as {
    render(): unknown;
    expandedSupersededFamilies: Set<string>;
    toggleSupersededPrepareFamily(familyKey: string): void;
  };
  const collapsedTpl = expandRepeat(collapsedView.render());
  const collapsedHtml = litText(collapsedTpl);
  assert.match(collapsedHtml, /data-testid=runs-row-pass-retry-1/);
  assert.doesNotMatch(collapsedHtml, /data-testid=runs-row-prep-fail-1/);
  assert.match(
    collapsedHtml,
    /data-testid="runs-superseded-prepare-toggle"[\s\S]*1 superseded prepare failure/,
  );

  // Clicking the inline disclosure toggle reveals the failed prepare row in place.
  const toggleClick = litButtonClick(collapsedTpl, 'runs-superseded-prepare-toggle') as
    | ((event: { stopPropagation(): void }) => void)
    | undefined;
  assert.ok(toggleClick, 'disclosure toggle button should wire @click');
  toggleClick({ stopPropagation() {} });
  const expandedHtml = renderExpandedText(collapsedView.render());
  assert.match(expandedHtml, /data-testid=runs-row-pass-retry-1/);
  assert.match(expandedHtml, /data-testid=runs-row-prep-fail-1/);
  assert.match(expandedHtml, /Hide 1 superseded prepare failure/);

  // Bypasses: status=failed, manageMode, search match, and run=<id> deep link show it directly.
  const failedFilterHtml = renderExpandedText(
    createRunListView(RunList, {
      runs,
      tab: 'all',
      statusFilter: 'failed',
      expandedSupersededFamilies: new Set<string>(),
    }).render(),
  );
  assert.match(failedFilterHtml, /data-testid=runs-row-prep-fail-1/);
  assert.doesNotMatch(failedFilterHtml, /runs-superseded-prepare-toggle/);

  const manageHtml = renderExpandedText(
    createRunListView(RunList, {
      runs,
      tab: 'active',
      manageMode: true,
      expandedSupersededFamilies: new Set<string>(),
    }).render(),
  );
  assert.match(manageHtml, /data-testid=runs-row-prep-fail-1/);
  assert.doesNotMatch(manageHtml, /runs-superseded-prepare-toggle/);

  const searchHtml = renderExpandedText(
    createRunListView(RunList, {
      runs,
      tab: 'active',
      searchQuery: 'stale lock',
      expandedSupersededFamilies: new Set<string>(),
    }).render(),
  );
  assert.match(searchHtml, /data-testid=runs-row-prep-fail-1/);
  assert.doesNotMatch(searchHtml, /runs-superseded-prepare-toggle/);

  const deepLinkHtml = renderExpandedText(
    createRunListView(RunList, {
      runs,
      tab: 'active',
      selectedRunId: 'prep-fail-1',
      expandedSupersededFamilies: new Set<string>(),
    }).render(),
  );
  assert.match(deepLinkHtml, /data-testid=runs-row-prep-fail-1/);
  assert.doesNotMatch(deepLinkHtml, /runs-superseded-prepare-toggle/);
});

test('runStatusTooltip and runs list badge explain reconciling status while preserving other tooltips', async (t) => {
  installFakeGateway(t);
  const { RECONCILING_STATUS_TOOLTIP, runStatusTooltip } =
    await import('./run-display-primitives.js');
  const { updateRuns } = await import('../../state.js');
  const { RunList } = await import('./run-list.js');

  const reconcilingRun = makeRun('reconciling-1', { status: 'reconciling' });
  const monitoringRun = makeRun('monitoring-1', { status: 'monitoring' });
  const postingReconcilingRun = makeRun('posting-1', {
    status: 'reconciling',
    decisions: [
      {
        id: 'dec-posting',
        type: 'engine_review_posting',
        title: 'Posting decision',
        description: 'Choose posting action',
        createdAt: '2026-11-05T10:00:00.000Z',
        actions: [],
      },
    ],
  });

  assert.equal(runStatusTooltip(reconcilingRun), RECONCILING_STATUS_TOOLTIP);
  assert.equal(
    runStatusTooltip(reconcilingRun),
    'Gateway is verifying live worker progress or settling an unresolved step before resuming monitoring',
  );
  assert.equal(runStatusTooltip(monitoringRun), 'monitoring');
  assert.equal(runStatusTooltip(monitoringRun, undefined), undefined);
  assert.equal(runStatusTooltip(postingReconcilingRun), 'Waiting for posting decision');

  updateRuns([reconcilingRun, monitoringRun], {
    summaryMeta: {
      totalCount: 2,
      summaryRunCount: 2,
      isTruncated: false,
      scope: 'returned-runs',
    },
    familySummaries: [],
    projectAnalytics: [],
  });
  const html = renderExpandedText(
    createRunListView(RunList, {
      runs: [reconcilingRun, monitoringRun],
      tab: 'active',
    }).render(),
  );
  assert.ok(
    html.includes(`title=${RECONCILING_STATUS_TOOLTIP}`),
    'reconciling badge should use explanatory tooltip',
  );
  assert.ok(html.includes('title=monitoring'), 'non-reconciling badge should preserve status');
});

test('Created column header toggles newest/oldest, renders createdAt cell, and hides default effort in dense rows', async (t) => {
  installFakeGateway(t);
  const { updateRuns } = await import('../../state.js');
  const { SORT_OPTIONS } = await import('./run-list-state.js');
  const { RunList } = await import('./run-list.js');

  assert.equal(SORT_OPTIONS.find((o) => o.value === 'newest')?.label, 'Created (newest)');
  assert.equal(SORT_OPTIONS.find((o) => o.value === 'oldest')?.label, 'Created (oldest)');

  const newerRun = makeRun('newer-1', {
    createdAt: '2026-12-18T12:00:00.000Z',
    updatedAt: '2026-12-18T12:30:00.000Z',
    metrics: { nudgeCount: 0, runner: 'codex', model: 'gpt-6.3-astra' },
  });
  const olderRun = makeRun('older-1', {
    createdAt: '2026-12-17T08:00:00.000Z',
    updatedAt: '2026-12-18T13:00:00.000Z',
    effort: 'high',
    metrics: { nudgeCount: 0, runner: 'claude', model: 'opus' },
  });
  updateRuns([newerRun, olderRun], {
    summaryMeta: {
      totalCount: 2,
      summaryRunCount: 2,
      isTruncated: false,
      scope: 'returned-runs',
    },
    familySummaries: [],
    projectAnalytics: [],
  });

  let persistedCount = 0;
  const view = createRunListView(RunList, {
    runs: [newerRun, olderRun],
    tab: 'active',
    sortBy: 'newest',
    _persistHashState() {
      persistedCount++;
    },
  }) as {
    render(): unknown;
    sortBy: string;
  };

  const initialTpl = expandRepeat(view.render());
  const initialHtml = litText(initialTpl);
  assert.match(initialHtml, /data-testid=runs-sort-created/);
  assert.match(
    initialHtml,
    /data-testid="runs-created"\s+title=2026-12-18T12:00:00\.000Z\s*>2026-12-18/,
  );
  assert.match(
    initialHtml,
    /data-testid="runs-created"\s+title=2026-12-17T08:00:00\.000Z\s*>2026-12-17/,
  );

  const badgeHideDefaults: boolean[] = [];
  const collectHideDefault = (node: unknown) => {
    if (Array.isArray(node)) {
      node.forEach(collectHideDefault);
      return;
    }
    if (node && typeof node === 'object') {
      const rec = node as { strings?: readonly string[]; values?: readonly unknown[] };
      if (Array.isArray(rec.strings) && Array.isArray(rec.values)) {
        const idx = rec.strings.findIndex((s) => s.includes('?hide-default-effort='));
        if (idx >= 0) badgeHideDefaults.push(Boolean(rec.values[idx]));
        rec.values.forEach(collectHideDefault);
      }
    }
  };
  collectHideDefault(initialTpl);
  assert.deepEqual(badgeHideDefaults, [true, true]);

  const findDynamicClick = (node: unknown, testId: string): (() => void) | undefined => {
    if (Array.isArray(node)) {
      for (const item of node) {
        const hit = findDynamicClick(item, testId);
        if (hit) return hit;
      }
      return undefined;
    }
    if (node && typeof node === 'object') {
      const rec = node as { strings?: readonly string[]; values?: readonly unknown[] };
      if (Array.isArray(rec.strings) && Array.isArray(rec.values)) {
        for (let i = 0; i < rec.values.length; i++) {
          if (rec.strings[i]?.includes('data-testid=') && rec.values[i] === testId) {
            const clickIdx = rec.strings.findIndex((s, j) => j > i && s.includes('@click='));
            if (clickIdx >= 0 && typeof rec.values[clickIdx] === 'function') {
              return rec.values[clickIdx] as () => void;
            }
          }
          const nested = findDynamicClick(rec.values[i], testId);
          if (nested) return nested;
        }
      }
    }
    return undefined;
  };

  const clickCreated = findDynamicClick(initialTpl, 'runs-sort-created');
  assert.ok(clickCreated, 'Created sort header should wire @click');

  clickCreated();
  assert.equal(view.sortBy, 'oldest');
  assert.equal(persistedCount, 1);
  const oldestHtml = renderExpandedText(view.render());
  assert.ok(
    oldestHtml.indexOf('data-testid=runs-row-older-1') <
      oldestHtml.indexOf('data-testid=runs-row-newer-1'),
    'oldest sort should order older createdAt first',
  );

  const clickCreatedAgain = findDynamicClick(expandRepeat(view.render()), 'runs-sort-created');
  assert.ok(clickCreatedAgain);
  clickCreatedAgain();
  assert.equal(view.sortBy, 'newest');
  assert.equal(persistedCount, 2);
});
