import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  TmuxWorkerNodeResult,
  TmuxWorkerSummary,
  TmuxWorkerWatchEntry,
} from '@farmslot/protocol';

import {
  buildFacetOptions,
  buildWorkerFilterOptions,
  countWorkerPanes,
  DEFAULT_HIDE_IDLE_SHELLS,
  filterNodesByIdleShells,
  filterNodesByWorkerPane,
  formatActiveTotalCount,
  formatIdleShellsPillLabel,
  formatSiblingExpandLabel,
  formatSubBarFilterSummary,
  formatTreeChildrenSummary,
  formatWorkerRowTitle,
  isFarmslotWatchEntry,
  isFarmslotWorker,
  isIdleTmuxShell,
  normalizeBadgeTone,
  readCollapsedSessionFolds,
  SESSION_GROUP_OPTIONS,
  sessionItemKeyExtractor,
  sessionItemType,
  SESSIONS_FOLDS_FIELD,
  showsKindFilter,
  type TmuxWorkerItem,
  toggleCollapsedFold,
  toggleKeyInSet,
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
    buildFacetOptions({ tmux: 3, 'needs-you': 0 }, 'all').map(({ label, testID }) => [
      label,
      testID,
    ]),
    [
      ['All', 'sessions-filter-all'],
      ['Needs you 0', 'sessions-filter-needs-you'],
      ['Runs', 'sessions-filter-runs'],
      ['Chats', 'sessions-filter-chats'],
      ['Tmux 3', 'sessions-filter-tmux'],
      ['Holding device', 'sessions-filter-holding-device'],
    ],
  );
  assert.equal(showsKindFilter('all', 'all'), false);
  assert.equal(showsKindFilter('needs-you', 'all'), true);
  // A link can name a kind under any facet, so it stays visible and can be cleared.
  assert.equal(showsKindFilter('chats', 'native'), true);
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
  assert.equal(
    sessionItemKeyExtractor(
      {
        type: 'session-group',
        key: 'repo:a',
        label: 'a',
        count: 1,
        activeCount: 1,
        attentionCount: 0,
        collapsed: false,
      },
      2,
    ),
    'group:repo:a',
  );
  assert.equal(
    sessionItemKeyExtractor({ type: 'idle-shells-toggle', hiddenCount: 2, hiding: true }, 0),
    'idle-shells-toggle',
  );
});

test('idle shells default hidden and filterNodesByIdleShells hides only explicit idle-shell sessions', () => {
  assert.equal(DEFAULT_HIDE_IDLE_SHELLS, true);

  const idleZsh = makeWorker({
    ref: { nodeId: 'macwork', session: 'shell-only', target: '%1', window: '0', pane: '0' },
    command: 'zsh',
    status: { source: 'tmux', label: 'idle', confidence: 'low', state: 'idle' },
  });
  const idleSiblingInAgentSession = makeWorker({
    ref: { nodeId: 'macwork', session: 'agent-session', target: '%2', window: '0', pane: '1' },
    command: 'zsh',
    status: { source: 'tmux', label: 'idle', confidence: 'low', state: 'idle' },
  });
  const agentPane = makeWorker({
    ref: { nodeId: 'macwork', session: 'agent-session', target: '%3', window: '0', pane: '0' },
    command: 'claude',
  });
  const unknownStateShell = makeWorker({
    ref: { nodeId: 'macwork', session: 'unknown-shell', target: '%4', window: '0', pane: '0' },
    command: 'zsh',
    status: { source: 'tmux', label: 'zsh in tmux', confidence: 'low', state: 'unknown' },
  });
  const staleStateShell = makeWorker({
    command: 'bash',
    status: { source: 'tmux', label: 'stale', confidence: 'low', state: 'stale' },
  });
  const missingStateShell = makeWorker({
    command: 'zsh',
    status: { source: 'tmux', label: 'idle', confidence: 'low' },
  });
  const activeShell = makeWorker({
    command: 'bash',
    status: { source: 'tmux', label: 'running', confidence: 'low', state: 'active' },
  });
  const waitingShell = makeWorker({
    command: 'zsh',
    status: {
      source: 'tmux',
      label: 'waiting',
      confidence: 'low',
      state: 'idle',
      requiresAttention: true,
    },
  });
  const hookShell = makeWorker({
    command: 'zsh',
    status: { source: 'hook', label: 'working', confidence: 'high', state: 'idle' },
  });

  assert.equal(isIdleTmuxShell(idleZsh), true);
  assert.equal(isIdleTmuxShell(unknownStateShell), false);
  assert.equal(isIdleTmuxShell(staleStateShell), false);
  assert.equal(isIdleTmuxShell(missingStateShell), false);
  assert.equal(isIdleTmuxShell(activeShell), false);
  assert.equal(isIdleTmuxShell(waitingShell), false);
  assert.equal(isIdleTmuxShell(hookShell), false);
  assert.equal(isIdleTmuxShell(agentPane), false);

  const miniIdleZsh = makeWorker({
    ref: { nodeId: 'mini', session: 'mini-shell', target: '%9', window: '0', pane: '0' },
    command: 'zsh',
    status: { source: 'tmux', label: 'idle', confidence: 'low', state: 'idle' },
  });

  const nodes: TmuxWorkerNodeResult[] = [
    {
      nodeId: 'macwork',
      connected: true,
      ok: true,
      observedAt: 1,
      workers: [idleZsh, agentPane, idleSiblingInAgentSession, unknownStateShell],
    },
    {
      nodeId: 'mini',
      connected: true,
      ok: true,
      observedAt: 1,
      workers: [miniIdleZsh],
    },
    {
      nodeId: 'offline',
      connected: false,
      ok: false,
      error: 'offline',
      observedAt: 1,
      workers: [],
    },
  ];

  // Only pure idle-shell sessions (macwork::shell-only and mini::mini-shell) are hidden/counted;
  // agent-session keeps its sibling untouched, and unknown-shell is never concealed.
  const hidden = filterNodesByIdleShells(nodes, true);
  assert.equal(hidden.idleShellCount, 2);
  assert.equal(hidden.hiddenIdleShellCount, 2);
  assert.deepEqual(
    hidden.nodes.map((node) => ({ id: node.nodeId, count: node.workers.length })),
    [
      { id: 'macwork', count: 3 },
      { id: 'offline', count: 0 },
    ],
  );

  const exempted = filterNodesByIdleShells(nodes, true, new Set(['macwork::shell-only']));
  assert.equal(exempted.idleShellCount, 1);
  assert.equal(exempted.hiddenIdleShellCount, 1);
  assert.deepEqual(
    exempted.nodes.map((node) => ({ id: node.nodeId, count: node.workers.length })),
    [
      { id: 'macwork', count: 4 },
      { id: 'offline', count: 0 },
    ],
  );

  const revealed = filterNodesByIdleShells(nodes, false);
  assert.equal(revealed.idleShellCount, 2);
  assert.equal(revealed.hiddenIdleShellCount, 0);
  assert.deepEqual(
    revealed.nodes.map((node) => ({ id: node.nodeId, count: node.workers.length })),
    [
      { id: 'macwork', count: 4 },
      { id: 'mini', count: 1 },
      { id: 'offline', count: 0 },
    ],
  );

  assert.equal(formatIdleShellsPillLabel(1, true), '1 idle shell hidden · Show');
  assert.equal(formatIdleShellsPillLabel(3, true), '3 idle shells hidden · Show');
  assert.equal(formatIdleShellsPillLabel(3, false), 'Showing 3 idle shells · Hide');
});

test('collapsible group and tree parent folds round-trip via canonical URL folds state with defaults omitted', () => {
  const params = new URLSearchParams();
  assert.deepEqual(SESSIONS_FOLDS_FIELD.read(params), {});

  const foldedGroup = toggleCollapsedFold({}, 'group', 'repo:o/r');
  const foldedBoth = toggleCollapsedFold(foldedGroup, 'parent', 'native:local/lead');
  SESSIONS_FOLDS_FIELD.write(params, foldedBoth);
  assert.ok(params.has('folds'));

  const restored = readCollapsedSessionFolds(SESSIONS_FOLDS_FIELD.read(params));
  assert.deepEqual([...restored.collapsedGroups], ['repo:o/r']);
  assert.deepEqual([...restored.collapsedParents], ['native:local/lead']);

  const cleared = toggleCollapsedFold(
    toggleCollapsedFold(foldedBoth, 'group', 'repo:o/r'),
    'parent',
    'native:local/lead',
  );
  SESSIONS_FOLDS_FIELD.write(params, cleared);
  assert.equal(params.has('folds'), false);
});

test('sub-bar filter summary, collapsible helpers, and compact item type match mobile polish contract', () => {
  assert.deepEqual(
    SESSION_GROUP_OPTIONS.map((option) => [option.value, option.label, option.testID]),
    [
      ['hierarchy', 'Tree', 'companion-sessions-group-hierarchy'],
      ['project', 'Repo', 'companion-sessions-group-project'],
      ['work', 'PR / Work', 'companion-sessions-group-work'],
      ['flat', 'Flat', 'companion-sessions-group-flat'],
    ],
  );

  assert.deepEqual(
    formatSubBarFilterSummary({ facet: 'all', kind: 'all', needsYouCount: 2, activeFacetCount: 8 }),
    { label: 'All', active: false, needsAttentionDot: true },
  );
  assert.deepEqual(
    formatSubBarFilterSummary({
      facet: 'needs-you',
      kind: 'native',
      needsYouCount: 2,
      activeFacetCount: 2,
    }),
    { label: 'Needs you · Chats', active: true, needsAttentionDot: false },
  );
  assert.deepEqual(
    formatSubBarFilterSummary({
      facet: 'needs-you',
      kind: 'all',
      needsYouCount: 2,
      activeFacetCount: 2,
    }),
    { label: 'Needs you 2', active: true, needsAttentionDot: false },
  );
  assert.deepEqual(
    formatSubBarFilterSummary({
      facet: 'holding-device',
      kind: 'all',
      needsYouCount: 0,
      activeFacetCount: 1,
    }),
    { label: 'Device 1', active: true, needsAttentionDot: false },
  );

  assert.equal(formatActiveTotalCount(2, 5), '2/5 active');
  assert.equal(formatTreeChildrenSummary(1, 3, false), '1/3 active · 3 children');
  assert.equal(formatTreeChildrenSummary(1, 1, true), '1/1 active · 1 child hidden');

  const added = toggleKeyInSet(new Set(['repo:a']), 'repo:b');
  assert.deepEqual([...added], ['repo:a', 'repo:b']);
  assert.deepEqual([...toggleKeyInSet(added, 'repo:a')], ['repo:b']);

  const compactItem = {
    type: 'session' as const,
    record: {
      key: 'run:r1' as const,
      ref: { entity: 'run' as const, runId: 'r1' },
      archetype: 'run' as const,
      title: 'R1',
      roles: {},
      executionCount: 1,
      links: { prs: [], prCount: 0, ticketCount: 0, runCount: 0, dropCount: 0 },
      tmuxLinkCount: 0,
      attention: { descendantCount: 0 },
      leases: [],
      leasesOverflow: false,
      layers: { passive: { failingChecks: 0 } },
      updatedAt: '',
      revision: 'r1',
    },
    depth: 0,
    childCount: 0,
    activeChildCount: 0,
    attentionChildCount: 0,
    collapsed: false,
    compact: true,
  };
  assert.equal(sessionItemType(compactItem), 'session-compact');
  assert.equal(sessionItemType({ ...compactItem, compact: false }), 'session');
});

test('All shows no count beside the run kind, which choosing All drops', () => {
  const counts = { all: 0, runs: 0 };
  const labels = (kind: 'run' | 'native') =>
    buildFacetOptions(counts, kind).map(({ label }) => label);
  assert.deepEqual([labels('run')[0], labels('native')[0]], ['All', 'All 0']);
});
