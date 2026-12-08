import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  TmuxWorkerNodeResult,
  TmuxWorkerSummary,
  TmuxWorkerWatchEntry,
} from '@farmslot/protocol';

import {
  buildTransportFilterOptions,
  buildWorkerFilterOptions,
  countWorkerPanes,
  filterNodesByWorkerPane,
  formatSiblingExpandLabel,
  formatWorkerRowTitle,
  isFarmslotWatchEntry,
  isFarmslotWorker,
  normalizeBadgeTone,
  sessionItemKeyExtractor,
  sessionItemType,
  type TmuxWorkerItem,
  watchEntryMatchesFilter,
  workerMatchesFilter,
} from './workers-list-model';

function makeWorker(overrides: Partial<TmuxWorkerSummary> = {}): TmuxWorkerSummary {
  return {
    ref: {
      nodeId: 'macwork',
      session: 'dev',
      target: '%1',
      window: '0',
      pane: '0',
    },
    status: {
      source: 'tmux',
      label: 'idle',
      confidence: 'low',
      stale: false,
    },
    command: 'zsh',
    ...overrides,
  };
}

function makeWatchEntry(overrides: Partial<TmuxWorkerWatchEntry> = {}): TmuxWorkerWatchEntry {
  const ref = { nodeId: 'macwork', session: 'dev', target: '%1' };
  return {
    id: 'macwork::%1',
    ref,
    live: true,
    item: {
      id: 'macwork::%1',
      nodeId: 'macwork',
      target: '%1',
      pinnedAt: 1,
      ref,
    },
    ...overrides,
  };
}

test('isFarmslotWorker and workerMatchesFilter partition Farmslot-linked and adhoc panes', () => {
  const adhoc = makeWorker();
  const linkedSlot = makeWorker({ linkedSlotId: 'macwork-ff-1' });
  const linkedRun = makeWorker({ linkedRunId: 'run-42' });
  const linkedFamily = makeWorker({ linkedFamilyId: 'fam-9' });

  assert.equal(isFarmslotWorker(adhoc), false);
  assert.equal(isFarmslotWorker(linkedSlot), true);
  assert.equal(isFarmslotWorker(linkedRun), true);
  assert.equal(isFarmslotWorker(linkedFamily), true);

  assert.equal(workerMatchesFilter(adhoc, 'all'), true);
  assert.equal(workerMatchesFilter(adhoc, 'adhoc'), true);
  assert.equal(workerMatchesFilter(adhoc, 'farmslot'), false);
  assert.equal(workerMatchesFilter(linkedSlot, 'all'), true);
  assert.equal(workerMatchesFilter(linkedSlot, 'adhoc'), false);
  assert.equal(workerMatchesFilter(linkedSlot, 'farmslot'), true);

  assert.deepEqual(countWorkerPanes([adhoc, linkedSlot, linkedRun]), {
    adhoc: 1,
    all: 3,
    farmslot: 2,
  });
});

test('filterNodesByWorkerPane keeps degraded nodes and drops empty healthy nodes', () => {
  const nodes: TmuxWorkerNodeResult[] = [
    {
      nodeId: 'macwork',
      connected: true,
      ok: true,
      observedAt: 1,
      workers: [makeWorker(), makeWorker({ linkedSlotId: 'slot-1' })],
    },
    {
      nodeId: 'mini',
      connected: true,
      ok: true,
      observedAt: 1,
      workers: [makeWorker({ linkedRunId: 'run-1' })],
    },
    {
      nodeId: 'offline',
      connected: false,
      ok: false,
      error: 'ssh timeout',
      observedAt: 1,
      workers: [],
    },
  ];

  const adhocNodes = filterNodesByWorkerPane(nodes, 'adhoc');
  assert.deepEqual(
    adhocNodes.map((node) => ({ id: node.nodeId, count: node.workers.length })),
    [
      { id: 'macwork', count: 1 },
      { id: 'offline', count: 0 },
    ],
  );
});

test('watchEntryMatchesFilter inspects live worker link metadata and falls back to saved item metadata', () => {
  const liveLinked = makeWatchEntry({
    worker: makeWorker({ linkedSlotId: 'slot-1' }),
  });
  const staleLinked = makeWatchEntry({
    live: false,
    item: {
      id: 'macwork::%2',
      nodeId: 'macwork',
      target: '%2',
      pinnedAt: 1,
      ref: { nodeId: 'macwork', session: 'slot', target: '%2' },
      linkedRunId: 'run-9',
    },
  });
  const staleAdhoc = makeWatchEntry({ live: false });

  assert.equal(isFarmslotWatchEntry(liveLinked), true);
  assert.equal(isFarmslotWatchEntry(staleLinked), true);
  assert.equal(isFarmslotWatchEntry(staleAdhoc), false);

  assert.equal(watchEntryMatchesFilter(liveLinked, 'farmslot'), true);
  assert.equal(watchEntryMatchesFilter(staleLinked, 'adhoc'), false);
  assert.equal(watchEntryMatchesFilter(staleAdhoc, 'adhoc'), true);
  assert.equal(watchEntryMatchesFilter(staleAdhoc, 'all'), true);
});

test('formatWorkerRowTitle, formatSiblingExpandLabel, and normalizeBadgeTone format row display', () => {
  const primaryItem: TmuxWorkerItem = {
    type: 'worker',
    worker: makeWorker({ ref: { nodeId: 'macwork', session: 'alpha', target: '%1' } }),
    role: 'primary',
    sessionKey: 'macwork::alpha',
    sessionPaneCount: 3,
    siblingCount: 2,
    expanded: false,
    isActive: true,
    isShell: false,
  };
  assert.equal(formatWorkerRowTitle(primaryItem), 'alpha');

  const siblingNamedWindow: TmuxWorkerItem = {
    ...primaryItem,
    role: 'sibling',
    worker: makeWorker({
      ref: {
        nodeId: 'macwork',
        session: 'alpha',
        target: '%2',
        window: '1',
        pane: '2',
        windowName: 'server',
      },
      command: 'node',
    }),
  };
  assert.equal(formatWorkerRowTitle(siblingNamedWindow), 'server · node');

  const siblingFallback: TmuxWorkerItem = {
    ...primaryItem,
    role: 'shell',
    worker: makeWorker({
      ref: { nodeId: 'macwork', session: 'alpha', target: '%3', window: '2', pane: '1' },
      command: undefined,
      title: undefined,
    }),
  };
  assert.equal(formatWorkerRowTitle(siblingFallback), 'pane 2:1');

  assert.equal(formatSiblingExpandLabel(false, 1), 'Show 1 other pane');
  assert.equal(formatSiblingExpandLabel(true, 3), 'Hide 3 other panes');

  assert.equal(normalizeBadgeTone('running'), 'ok');
  assert.equal(normalizeBadgeTone('ok'), 'ok');
  assert.equal(normalizeBadgeTone('fail'), 'warn');
  assert.equal(normalizeBadgeTone('warn'), 'warn');
  assert.equal(normalizeBadgeTone('muted'), 'muted');
});

test('filter option builders and list key/type helpers match Sessions contract', () => {
  assert.deepEqual(
    buildTransportFilterOptions('all', { all: 5, native: 2, tmux: 3 }).map((opt) => ({
      label: opt.label,
      icon: opt.icon,
      testID: opt.testID,
    })),
    [
      { label: 'All 5', icon: undefined, testID: 'sessions-filter-all' },
      { label: 'Chat 2', icon: 'chatbubble-outline', testID: 'sessions-filter-native' },
      { label: 'Tmux 3', icon: undefined, testID: 'sessions-filter-tmux' },
    ],
  );
  assert.deepEqual(
    buildTransportFilterOptions('tmux', { all: 5, native: 2, tmux: 3 }).map((opt) => opt.label),
    ['All', 'Chat', 'Tmux 3'],
  );
  assert.deepEqual(
    buildWorkerFilterOptions({ adhoc: 2, farmslot: 1, all: 3 }).map((opt) => opt.label),
    ['Non-Farmslot 2', 'Farmslot 1', 'All tmux 3'],
  );

  const workerItem: TmuxWorkerItem = {
    type: 'worker',
    worker: makeWorker(),
    role: 'primary',
    sessionKey: 'macwork::dev',
    sessionPaneCount: 1,
    siblingCount: 0,
    expanded: false,
    isActive: false,
    isShell: true,
  };
  assert.equal(sessionItemType(workerItem), 'worker');
  assert.equal(sessionItemKeyExtractor(workerItem, 4), 'worker:macwork:%1:4');
  assert.equal(sessionItemKeyExtractor({ type: 'watch-header', count: 2 }, 0), 'watch-header');
  assert.equal(sessionItemKeyExtractor({ type: 'native-header', count: 1 }, 0), 'native-header');
});
