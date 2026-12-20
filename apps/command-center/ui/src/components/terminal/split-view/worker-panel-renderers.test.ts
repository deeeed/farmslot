import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type {
  CopilotRuntimeSession,
  NativeSessionInfo,
  RunListRow,
  SlotStatus,
  TmuxWorkerSummary,
} from '@farmslot/protocol';
import { NATIVE_LIVENESS_QUIET_MAX_MS, type ViewStateField } from '@farmslot/protocol';

import { litBindings, litText } from '../../../testing/lit-text.js';
import { SESSIONS_CATALOG_EXPANDED_KEY } from '../../../utils/terminal-split-storage.js';

import type { TerminalSplitViewHost } from './types.js';

const BASE_NOW_MS = Date.parse('2026-12-07T12:00:00.000Z');
const stored = new Map<string, string>();
Object.assign(globalThis, {
  location: { hash: '#terminal' },
  localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  },
});

let mockSlots: SlotStatus[] = [];
const mockNativeSnapshots = new Map<
  string,
  { pendingRequests?: unknown[]; lastEventAt?: string; events?: unknown[] }
>();

mock.module('../../../gateway-client.js', {
  namedExports: {
    gateway: {
      connectionState: 'connected',
      resourceConnectionId: 1,
      isGlobalAdmin: true,
      request: async () => ({}),
    },
  },
});

mock.module('../../../state.js', {
  namedExports: {
    getState: () => ({
      globalFilters: { projects: [], machines: [] },
      fleet: { slots: mockSlots },
      runs: [],
    }),
    subscribe: () => () => undefined,
  },
});

mock.module('../../../resource-cache.js', {
  namedExports: {
    getResourceIsGlobalAdmin: () => true,
    getResourceWorkspaceKey: () => 'test-workspace',
    getResourceWorkspaceAccess: () => 'farm',
    getResourceNativeOwnerId: () => 'test-owner',
    subscribeResourceCache: () => () => undefined,
    getResourceCache: () => ({
      conversations: {
        peek: ({ sessionId, executionNodeId }: { sessionId: string; executionNodeId: string }) => {
          const data = mockNativeSnapshots.get(`${executionNodeId}:${sessionId}`);
          return data ? { status: 'ready', data } : undefined;
        },
      },
    }),
  },
});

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

const renderText = (tpl: unknown) => litText(expandRepeat(tpl));
const renderBindings = (tpl: unknown, binding: string | RegExp) =>
  litBindings(expandRepeat(tpl), binding);

const { renderWorkerPanel } = await import('./worker-panel-renderers.js');
const { SessionSearchController, sessionListViewBindings } =
  await import('./session-tree-renderers.js');
const { buildSplitViewPanes, renderSplitViewGrid, renderSplitViewToolbar } =
  await import('./grid-renderers.js');
const { loadSavedSplitView } = await import('./persistence-controller.js');
const {
  closeAllDisplayedPanes,
  handleSplitViewKeyDown,
  openSlotPane,
  toggleAttentionFilter,
  toggleSessionsCatalog,
} = await import('./pane-actions-controller.js');

function makeHost(overrides: Partial<TerminalSplitViewHost> = {}): TerminalSplitViewHost {
  return {
    initialSlot: '',
    initialRun: '',
    _selectedRuns: [],
    _runs: [],
    _selectedContexts: {},
    _availableSlots: [],
    _selectedSlots: [],
    _selectedWorkers: [],
    _selectedNativeSessions: [],
    _layout: 'auto',
    _draggingPane: null,
    _paneMountOrder: [],
    _sessionTints: {},
    _tintPickerOpen: null,
    _expandedPane: null,
    _hydrating: false,
    _tmuxWorkers: [],
    _workerWatchItems: [],
    _workerListError: '',
    _workerSearch: '',
    _sessionGroup: 'hierarchy',
    _sessionSearch: new SessionSearchController({ requestUpdate: () => undefined }, () =>
      Promise.reject(new Error('search not stubbed')),
    ),
    _endingSession: null,
    _endSessionError: '',
    _workerPaneFilter: 'adhoc',
    _transportFilter: 'all',
    _showClosedNative: false,
    _sessionsCatalogExpanded: false,
    _attentionFilter: 'all',
    _attentionNow: BASE_NOW_MS,
    _nativeSessions: [],
    _copilotSession: null,
    _localGatewayMachine: 'node-a',
    _nativePanesRestoredFromUrl: false,
    _workerObservation: { status: 'ready' },
    _workerInventoryVerified: true,
    _workerSessions: new Set<string>(),
    _workerNodesWithoutObservation: new Set<string>(),
    _globalFilters: { projects: [], machines: [] },
    activeRunsQuery: { state: { status: 'ready' }, belongsToWorkspace: true } as never,
    copilotQuery: { setQuery: () => undefined, belongsToWorkspace: true } as never,
    nativeSessionsQuery: { setQuery: () => undefined, belongsToWorkspace: true } as never,
    workerQuery: { ready: true, actable: true, retry: () => undefined } as never,
    _hasCurrentWorkerSession: () => true,
    isConnected: true,
    renderRoot: { querySelectorAll: () => [] } as unknown as HTMLElement,
    requestUpdate: () => undefined,
    ...overrides,
  };
}

function makeNative(id: string, overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id,
    executionNodeId: 'node-a',
    runner: 'claude',
    model: 'sonnet',
    cwd: '/workspace/demo',
    state: 'running',
    ...overrides,
  } as NativeSessionInfo;
}

function makeRun(id: string, overrides: Partial<RunListRow> = {}): RunListRow {
  return {
    id,
    project: 'alpha-app',
    slotId: 'node-a-1',
    status: 'monitoring',
    flowType: 'dev',
    mode: 'autonomous',
    lane: 'primary',
    ticketOrPr: 'TASK-42',
    branch: 'feat/ux',
    createdAt: '2026-12-07T11:55:00.000Z',
    updatedAt: '2026-12-07T11:55:00.000Z',
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, runner: 'claude', model: 'sonnet' },
    ...overrides,
  } as RunListRow;
}

function makeSlot(slot: string, overrides: Partial<SlotStatus> = {}): SlotStatus {
  return {
    slot,
    machine: 'node-a',
    platform: 'cli',
    project: 'alpha-app',
    health: { ssh: 'LOCAL', device: '-', devserver: 'OK', cdp: '-', fixtures: 'OK' },
    branch: 'main',
    agent: 'idle',
    enabled: true,
    dispatchable: true,
    lifecycle: 'busy',
    phase: 'working',
    warm: false,
    taskId: null,
    taskFile: null,
    dispatchedAt: null,
    completedAt: null,
    runner: 'claude',
    model: 'sonnet',
    deviceName: null,
    taskPhase: null,
    taskStepProgress: null,
    ...overrides,
  };
}

function makeWorker(
  session: string,
  overrides: Partial<TmuxWorkerSummary> = {},
): TmuxWorkerSummary {
  return {
    ref: { nodeId: 'node-a', session, target: '%1', window: '0', pane: '0' },
    status: { label: 'running', source: 'tmux', confidence: 'medium', state: 'active' },
    ...overrides,
  };
}

test('sessions catalog renders collapsed by default with compact bar, inline search, and no drawer or alert strip when healthy', () => {
  stored.clear();
  mockSlots = [];
  mockNativeSnapshots.clear();

  const host = makeHost({
    _nativeSessions: [makeNative('n-1', { name: 'builder', state: 'running' })],
    _tmuxWorkers: [makeWorker('shell-1')],
  });

  const html = renderText(renderWorkerPanel(host));
  assert.match(html, /data-catalog-expanded=false/);
  assert.match(html, /data-testid="sessions-catalog-toggle"/);
  assert.match(html, /aria-expanded=false/);
  assert.match(html, /Sessions · 2/);
  assert.match(html, /class="worker-search"/);
  assert.match(html, /Running \(2\)/);
  assert.doesNotMatch(html, /data-testid="sessions-catalog-drawer"/);
  assert.doesNotMatch(html, /class="worker-list"/);
  assert.doesNotMatch(html, /worker-panel-hint/);
  assert.doesNotMatch(html, /sessions-alert-strip/);
});

test('typing in search auto-expands matching sessions and clearing restores collapsed preference', () => {
  stored.clear();
  mockSlots = [];
  mockNativeSnapshots.clear();

  const host = makeHost({
    _sessionsCatalogExpanded: false,
    _nativeSessions: [
      makeNative('n-alpha', { name: 'alpha-agent', cwd: '/workspace/alpha' }),
      makeNative('n-beta', { name: 'beta-agent', cwd: '/workspace/beta' }),
    ],
  });

  host._workerSearch = 'alpha';
  const expandedHtml = renderText(renderWorkerPanel(host));
  assert.match(expandedHtml, /data-catalog-expanded=true/);
  assert.match(expandedHtml, /sessions-catalog-drawer/);
  assert.match(expandedHtml, /alpha-agent/);
  assert.doesNotMatch(expandedHtml, /beta-agent/);
  assert.equal(host._sessionsCatalogExpanded, false, 'search does not mutate saved preference');

  host._workerSearch = '';
  const restoredHtml = renderText(renderWorkerPanel(host));
  assert.match(restoredHtml, /data-catalog-expanded=false/);
  assert.doesNotMatch(restoredHtml, /data-testid="sessions-catalog-drawer"/);
});

test('catalog toggle persists expanded/collapsed state across reloads', () => {
  stored.clear();
  const host = makeHost();

  toggleSessionsCatalog(host, false);
  assert.equal(host._sessionsCatalogExpanded, true);
  assert.equal(stored.get(SESSIONS_CATALOG_EXPANDED_KEY), 'true');

  const reloaded = makeHost();
  loadSavedSplitView(reloaded);
  assert.equal(reloaded._sessionsCatalogExpanded, true);
  assert.match(renderText(renderWorkerPanel(reloaded)), /data-catalog-expanded=true/);

  toggleSessionsCatalog(reloaded, true);
  assert.equal(reloaded._sessionsCatalogExpanded, false);
  assert.equal(stored.get(SESSIONS_CATALOG_EXPANDED_KEY), 'false');
});

test('collapsed alert strip surfaces untiled attention/stalled items and clicking Needs input / Stalled chips filters and expands', () => {
  stored.clear();
  mockSlots = [makeSlot('node-a-1', { currentRunId: 'run-blocked' })];
  mockNativeSnapshots.clear();
  mockNativeSnapshots.set('node-a:n-stale', {
    lastEventAt: new Date(BASE_NOW_MS - NATIVE_LIVENESS_QUIET_MAX_MS - 120_000).toISOString(),
  });

  const host = makeHost({
    _sessionsCatalogExpanded: false,
    _nativeSessions: [
      makeNative('n-wait', { name: 'agent-wait', state: 'waiting' }),
      makeNative('n-stale', { name: 'agent-stale', state: 'running' }),
      makeNative('n-ok', { name: 'agent-ok', state: 'running' }),
    ],
    _runs: [
      makeRun('run-blocked', { slotId: 'node-a-1', status: 'blocked', ticketOrPr: 'TASK-99' }),
    ],
  });

  // Collapsed state shows untiled alert strip with clickable chips
  const collapsedTpl = renderWorkerPanel(host);
  const collapsedHtml = renderText(collapsedTpl);
  assert.match(collapsedHtml, /Needs input \(2\)/);
  assert.match(collapsedHtml, /Stalled \(1\)/);
  assert.match(collapsedHtml, /sessions-alert-strip/);
  assert.match(collapsedHtml, /agent-wait/);
  assert.match(collapsedHtml, /node-a-1 \(TASK-99\)/);
  assert.match(collapsedHtml, /agent-stale/);

  // Clicking an alert chip tiles the session inline
  const clickHandlers = renderBindings(collapsedTpl, '@click=') as Array<() => void>;
  // Order: toggle, needs-input, stalled, running and active pills, then alert strip chips
  const firstAlertClick = clickHandlers[5];
  assert.equal(typeof firstAlertClick, 'function');
  firstAlertClick!();
  assert.equal(host._selectedNativeSessions.length, 1);
  assert.equal(host._selectedNativeSessions[0]?.sessionId, 'n-wait');

  // Clicking Needs input chip filters to needs-input items and expands drawer
  toggleAttentionFilter(host, 'needs-input');
  const needsInputHtml = renderText(renderWorkerPanel(host));
  assert.match(needsInputHtml, /data-catalog-expanded=true/);
  assert.match(needsInputHtml, /sessions-filter-attention/);
  assert.match(needsInputHtml, /agent-wait/);
  assert.match(needsInputHtml, /TASK-99/);
  assert.doesNotMatch(needsInputHtml, /agent-ok/);
  assert.doesNotMatch(needsInputHtml, /agent-stale/);

  // Clicking Stalled chip switches filter to stalled items
  toggleAttentionFilter(host, 'stalled');
  const stalledHtml = renderText(renderWorkerPanel(host));
  assert.match(stalledHtml, /agent-stale/);
  assert.doesNotMatch(stalledHtml, /agent-wait/);
  assert.doesNotMatch(stalledHtml, /agent-ok/);
});

test('Running, Active and Idle pills filter in one click and combine with search qualifiers', () => {
  stored.clear();
  mockSlots = [];
  mockNativeSnapshots.clear();
  const host = makeHost({
    _nativeSessions: [
      makeNative('n-run', { name: 'agent-run', state: 'running' }),
      makeNative('n-wait', { name: 'agent-wait', state: 'waiting' }),
      makeNative('n-idle', { name: 'agent-idle', state: 'idle' }),
      makeNative('n-closed', { name: 'agent-closed', state: 'closed' }),
    ],
    _workerWatchItems: [
      {
        id: 'node-a:gone:1',
        label: 'gone-pane',
        ref: { nodeId: 'node-a', session: 'gone', target: 'gone:0.0' },
      } as never,
    ],
  });
  const press = (name: string) => {
    const html = renderText(renderWorkerPanel(host));
    const pills = [...html.matchAll(/data-testid=sessions-chip-([\w-]+)/g)].map(([, id]) => id);
    const index = pills.indexOf(name);
    assert.notEqual(index, -1, `${name} pill is rendered`);
    // The catalog toggle is the first click binding; pills follow in render order.
    (renderBindings(renderWorkerPanel(host), '@click=') as Array<() => void>)[index + 1]!();
  };
  const shown = () => {
    const html = renderText(renderWorkerPanel(host));
    return ['run', 'wait', 'idle', 'closed'].filter((id) => html.includes(`agent-${id}`));
  };

  const bar = renderText(renderWorkerPanel(host));
  assert.match(bar, /Running \(1\)/);
  assert.match(bar, /Active \(2\)/);
  assert.match(bar, /Idle \(1\)/);

  press('running');
  assert.deepEqual(shown(), ['run']);
  press('active');
  assert.deepEqual(shown(), ['run', 'wait']);
  host._workerSearch = 'state:active agent-wait';
  assert.deepEqual(shown(), ['wait']);
  host._workerSearch = '';
  press('idle');
  assert.deepEqual(shown(), ['idle']);
  assert.doesNotMatch(renderText(renderWorkerPanel(host)), /gone-pane/, 'a gone pane is not idle');
  assert.match(renderText(renderWorkerPanel(host)), /Sessions · 1\//);

  // The last idle session leaves: the pressed pill stays so the filter can be cleared.
  host._nativeSessions = host._nativeSessions.filter((session) => session.id !== 'n-idle');
  press('idle');
  assert.equal(host._attentionFilter, 'all');
  assert.doesNotMatch(renderText(renderWorkerPanel(host)), /sessions-chip-idle/);
});

test('toolbar slot selectors and tiled grid panes render attention dots, borders, and inline native badges', () => {
  stored.clear();
  mockNativeSnapshots.clear();
  mockSlots = [
    makeSlot('node-a-1', { currentRunId: 'run-blocked' }),
    makeSlot('node-a-2', { currentRunId: 'run-ok' }),
  ];

  const host = makeHost({
    _availableSlots: ['node-a-1', 'node-a-2'],
    _selectedSlots: ['node-a-1', 'node-a-2'],
    _selectedNativeSessions: [{ sessionId: 'n-wait', executionNodeId: 'node-a' }],
    _nativeSessions: [makeNative('n-wait', { name: 'agent-wait', state: 'waiting' })],
    _runs: [
      makeRun('run-blocked', { slotId: 'node-a-1', status: 'blocked' }),
      makeRun('run-ok', { slotId: 'node-a-2', status: 'monitoring' }),
    ],
  });

  const { max, slotsToShow, allPanes, panes } = buildSplitViewPanes(host);
  const toolbarHtml = renderText(renderSplitViewToolbar(host, slotsToShow, allPanes.length, max));
  assert.match(toolbarHtml, /data-pane-attention-dot=needs-input[^>]*role="img"/);
  assert.match(toolbarHtml, /data-pane-attention-dot=working[^>]*role="img"/);

  const gridHtml = renderText(renderSplitViewGrid(host, { panes }));
  assert.match(gridHtml, /class="pane-slot split-pane"[^>]*data-pane-attention=needs-input/);
  assert.match(gridHtml, /class="pane-slot split-pane"[^>]*data-pane-attention=working/);
  assert.match(gridHtml, /class="native-grid-pane"[^>]*data-pane-attention=needs-input/);
  assert.match(gridHtml, /data-testid="native-pane-attention-badge"/);
});

test('closed/failed native sessions never inflate Needs input, transport filter is preserved, read errors surface on compact bar, and openSlotPane drops empty placeholders', () => {
  stored.clear();
  mockSlots = [];
  mockNativeSnapshots.clear();

  const host = makeHost({
    _showClosedNative: true,
    _transportFilter: 'tmux',
    _workerListError: 'node-a unavailable',
    _nativeSessions: [
      makeNative('n-dead-failed', { name: 'dead-failed', state: 'failed', error: 'crashed' }),
      makeNative('n-dead-closed', { name: 'dead-closed', state: 'closed', error: 'exited' }),
      makeNative('n-live-wait', { name: 'live-wait', state: 'waiting' }),
    ],
    _layout: '2x1',
    _selectedSlots: ['', ''],
    _selectedNativeSessions: [{ sessionId: 'n-live-wait', executionNodeId: 'node-a' }],
  });

  const collapsedHtml = renderText(renderWorkerPanel(host));
  assert.match(
    collapsedHtml,
    /Needs input \(1\)/,
    'closed/failed sessions must not inflate Needs input',
  );
  assert.match(collapsedHtml, /data-testid="sessions-bar-error"/);
  assert.doesNotMatch(collapsedHtml, /aria-controls=sessions-catalog-drawer/);

  // Attention filter surfaces native session without mutating saved tmux transport preference
  toggleAttentionFilter(host, 'needs-input');
  assert.equal(host._transportFilter, 'tmux');
  const filteredHtml = renderText(renderWorkerPanel(host));
  assert.match(filteredHtml, /aria-controls=sessions-catalog-drawer/);
  assert.match(filteredHtml, /live-wait/);
  assert.doesNotMatch(filteredHtml, /dead-failed/);
  assert.doesNotMatch(filteredHtml, /dead-closed/);

  // openSlotPane drops empty '' placeholders rather than evicting real native panes
  openSlotPane(host, 'node-a-1');
  assert.deepEqual(host._selectedSlots, ['node-a-1']);
  assert.equal(host._selectedNativeSessions.length, 1);
});

test('alert strip chips show truncated reasons inline and full reasons in tooltips', () => {
  stored.clear();
  mockSlots = [makeSlot('node-a-1', { currentRunId: 'run-decision' })];
  mockNativeSnapshots.clear();
  mockNativeSnapshots.set('node-a:n-approve', {
    pendingRequests: [{ id: 'req-1' }],
  });

  const longDecisionTitle =
    'Approve pull request #415 after verifying all release checklist assertions';
  const host = makeHost({
    _sessionsCatalogExpanded: false,
    _nativeSessions: [makeNative('n-approve', { name: 'agent-1', state: 'running' })],
    _runs: [
      makeRun('run-decision', {
        slotId: 'node-a-1',
        status: 'monitoring',
        ticketOrPr: 'PR-415',
        decisions: [
          {
            id: 'dec-1',
            type: 'plan_confirmation',
            title: longDecisionTitle,
            description: 'Ready for review',
            actions: [],
            createdAt: '2026-12-07T11:58:00.000Z',
          },
        ],
      }),
    ],
    _tmuxWorkers: [
      makeWorker('stale-same-label', {
        status: {
          label: 'Stalled',
          source: 'hook',
          confidence: 'low',
          state: 'stale',
          stale: true,
          requiresAttention: true,
          attentionReason: 'stale-signal',
        },
      }),
    ],
  });

  const tpl = renderWorkerPanel(host);
  const html = renderText(tpl);
  assert.match(html, /agent-1 \(claude · sonnet\) · Needs approval — 1 pending request/);
  assert.match(html, /node-a-1 \(PR-415\) · Needs decision — Approve pull request #415 after ver…/);
  // Duplicate detail matching label is omitted instead of rendering "Stalled — Stalled".
  assert.doesNotMatch(html, /Stalled — Stalled/);

  const titles = renderBindings(tpl, 'title=') as string[];
  assert.ok(
    titles.some((title) => title.includes(longDecisionTitle) && title.includes('(click to tile)')),
    'tooltip should include the full untruncated decision reason',
  );
});

test('toolbar Close all button and Alt+Shift+W shortcut clear all displayed panes', () => {
  stored.clear();
  mockSlots = [];
  mockNativeSnapshots.clear();

  let syncedQueries = 0;
  const host = makeHost({
    _availableSlots: ['node-a-1'],
    _selectedSlots: ['node-a-1'],
    _selectedRuns: ['run-1'],
    _selectedWorkers: [{ nodeId: 'node-a', session: 'dev', target: '%1' }],
    _selectedNativeSessions: [{ sessionId: 'n-1', executionNodeId: 'node-a' }],
    _expandedPane: 'run:run-1',
    copilotQuery: {
      setQuery: () => {
        syncedQueries += 1;
      },
      belongsToWorkspace: true,
    } as never,
    nativeSessionsQuery: { setQuery: () => undefined, belongsToWorkspace: true } as never,
  });

  const emptyHost = makeHost();
  const emptyPanes = buildSplitViewPanes(emptyHost);
  assert.doesNotMatch(
    renderText(
      renderSplitViewToolbar(
        emptyHost,
        emptyPanes.slotsToShow,
        emptyPanes.allPanes.length,
        emptyPanes.max,
      ),
    ),
    /sessions-close-all/,
  );

  const built = buildSplitViewPanes(host);
  const toolbarTpl = renderSplitViewToolbar(
    host,
    built.slotsToShow,
    built.allPanes.length,
    built.max,
  );
  const toolbarHtml = renderText(toolbarTpl);
  assert.match(toolbarHtml, /data-testid="sessions-close-all"/);
  assert.match(toolbarHtml, /Close all \(4\)/);
  assert.match(toolbarHtml, /Alt\+Shift\+W/);

  closeAllDisplayedPanes(host);
  assert.deepEqual(host._selectedSlots, []);
  assert.deepEqual(host._selectedRuns, []);
  assert.deepEqual(host._selectedWorkers, []);
  assert.deepEqual(host._selectedNativeSessions, []);
  assert.equal(host._expandedPane, null);
  assert.equal(syncedQueries, 1);

  // Alt+Shift+W ignores editable inputs and fires for non-editable targets (including macOS Option+Shift+W).
  host._selectedSlots = ['node-a-1'];
  host._selectedRuns = ['run-1'];
  let prevented = false;
  const inputEvent = {
    altKey: true,
    shiftKey: true,
    ctrlKey: false,
    metaKey: false,
    key: 'W',
    code: 'KeyW',
    target: { tagName: 'INPUT' },
    composedPath: () => [{ tagName: 'INPUT' }],
    preventDefault: () => {
      prevented = true;
    },
  } as unknown as KeyboardEvent;
  assert.equal(handleSplitViewKeyDown(host, inputEvent), false);
  assert.equal(prevented, false);
  assert.equal(host._selectedSlots.length, 1);

  const macOptionShiftW = {
    altKey: true,
    shiftKey: true,
    ctrlKey: false,
    metaKey: false,
    key: '„',
    code: 'KeyW',
    target: { tagName: 'DIV' },
    composedPath: () => [{ tagName: 'DIV' }],
    preventDefault: () => {
      prevented = true;
    },
  } as unknown as KeyboardEvent;
  assert.equal(handleSplitViewKeyDown(host, macOptionShiftW), true);
  assert.equal(prevented, true);
  assert.deepEqual(host._selectedSlots, []);
  assert.deepEqual(host._selectedRuns, []);

  // Second press with 0 panes is a no-op.
  assert.equal(handleSplitViewKeyDown(host, macOptionShiftW), false);
});

test('#sessions renders the shared session tree with lane rollups, orphan promotion, and grouping modes', () => {
  stored.clear();
  mockSlots = [];
  mockNativeSnapshots.clear();
  const parentId = '11111111-1111-4111-8111-111111111111';
  const pr = {
    host: 'github.com',
    repo: 'deeeed/farmslot',
    number: 3012,
    url: 'https://github.com/deeeed/farmslot/pull/3012',
    source: 'auto' as const,
    attachedAt: '2026-12-17T00:00:00.000Z',
  };
  const links = { repo: 'deeeed/farmslot', prs: [pr], tickets: [], runIds: [], dropIds: [] };
  const host = makeHost({
    _sessionsCatalogExpanded: true,
    _transportFilter: 'native',
    _nativeSessions: [
      makeNative(parentId, { name: 'lead', workLinks: links }),
      makeNative('child-a', {
        name: 'lane-a',
        state: 'waiting',
        hierarchy: { parentSessionId: parentId, parentExecutionNodeId: 'node-a' },
      }),
      makeNative('orphan', {
        name: 'orphan-lane',
        hierarchy: { parentSessionId: 'gone-parent', parentExecutionNodeId: 'node-a' },
      }),
    ],
  });
  const tree = renderText(renderWorkerPanel(host));
  assert.match(tree, /data-testid=sessions-group-hierarchy[^>]*>\s*Tree/);
  assert.match(tree, /data-session-key=node-a\/child-a\s+data-session-depth=1\s/);
  assert.match(tree, /1 lane · 2\/2 active · 1 need input/);
  assert.match(
    tree,
    /data-session-key=node-a\/orphan\s+data-session-depth=0\s+data-promoted-from=node-a\/gone-parent/,
  );

  host._sessionGroup = 'work';
  const work = renderText(renderWorkerPanel(host));
  assert.match(work, /data-session-group=pr:github.com\/deeeed\/farmslot#3012/);
  assert.match(work, /data-session-group=none/);
  assert.doesNotMatch(work, /data-session-depth=1\s/);
});

/** A catalog host whose gateway answers every search with `sessionIds`, closed ones included. */
function searchHost(sessionIds: readonly string[], sessions: NativeSessionInfo[]) {
  stored.clear();
  mockSlots = [];
  mockNativeSnapshots.clear();
  const requests: string[] = [];
  let settle = () => {};
  const host = makeHost({
    _transportFilter: 'native',
    _nativeSessions: sessions,
    _sessionSearch: new SessionSearchController(
      { requestUpdate: () => settle() },
      async (request) => {
        requests.push(request);
        return {
          hits: sessionIds.map((sessionId) => ({
            sessionId,
            executionNodeId: 'node-a',
            updatedAt: '2026-12-17T00:00:00.000Z',
            matchReasons: ['pr' as const],
          })),
          truncated: false,
          engine: 'fts5',
          elapsedMs: 1,
        };
      },
      0,
    ),
  });
  /** Applies a query the way `willUpdate` does, waits for its answer, and renders. */
  const search = async (query: string) => {
    const answered = new Promise<void>((resolve) => {
      settle = resolve;
    });
    host._workerSearch = query;
    host._sessionSearch.sync(query, host._showClosedNative);
    // An unchanged request keeps its answer and asks nothing, so there is no reply to wait for.
    if (!host._sessionSearch.answer) await answered;
    return renderText(renderWorkerPanel(host));
  };
  return { host, requests, search };
}

test('#sessions search keeps native.session.search hits that local text would miss', async () => {
  const { host, requests, search } = searchHost(
    ['n-hit'],
    [makeNative('n-hit', { name: 'lane-hit' }), makeNative('n-miss', { name: 'lane-miss' })],
  );
  host._workerSearch = 'pr:3012';
  assert.doesNotMatch(renderText(renderWorkerPanel(host)), /lane-hit/);
  const html = await search('pr:3012');
  assert.deepEqual(requests, ['pr:3012 state:active']);
  assert.match(html, /lane-hit/);
  assert.match(html, /data-testid="session-match-cue"[^>]*>\s*Matched linked PR/);
  assert.doesNotMatch(html, /lane-miss/);
  // A new query drops the old answer at once, before its own debounce or reply.
  host._workerSearch = 'pr:9999';
  host._sessionSearch.sync('pr:9999', false);
  assert.equal(host._sessionSearch.answer, null);
  assert.doesNotMatch(renderText(renderWorkerPanel(host)), /lane-hit/);
  host._sessionSearch.sync('', false);
  assert.equal(host._sessionSearch.answer, null);
});

test('#sessions search hides closed sessions until Show closed or state:closed, and ranks titles first', async () => {
  const { host, requests, search } = searchHost(
    ['n-closed', 'n-branch', 'n-lead'],
    [
      makeNative('n-branch', {
        name: 'adr080-lane',
        workLinks: { branch: 'feat/lead', prs: [], tickets: [], runIds: [], dropIds: [] },
      }),
      makeNative('n-lead', { name: 'lead' }),
      makeNative('n-closed', { name: 'lead-closed', state: 'closed' }),
    ],
  );
  const order = (html: string) =>
    [...html.matchAll(/data-native-session=(\S+)/g)].map((match) => match[1]);
  const hidden = await search('lead');
  assert.deepEqual(order(hidden), ['n-lead', 'n-branch']);
  assert.match(hidden, /Sessions · 2\/2/);
  assert.match(hidden, />\s*Matched branch feat\/lead\s*</);
  // Turning Show closed on asks again for the unchanged text, now with closed sessions included.
  host._showClosedNative = true;
  assert.deepEqual(order(await search('lead')), ['n-lead', 'n-closed', 'n-branch']);
  host._showClosedNative = false;
  assert.deepEqual(order(await search('lead state:closed')), ['n-closed']);
  assert.deepEqual(requests, ['lead state:active', 'lead', 'lead state:closed']);
});

test('#sessions search hits on the Co-Pilot session keep its single pinned card', async () => {
  stored.clear();
  mockSlots = [];
  mockNativeSnapshots.clear();
  const copilot = {
    runtimeId: 'gateway-copilot',
    status: 'running',
    nativeSession: { sessionId: 'n-copilot', executionNodeId: 'node-a' },
    runner: 'pi',
    model: 'example/model',
    autostart: true,
    safetyTier: 'sandboxed',
    checkout: { path: '/w', branch: 'main', head: 'abc', dirtyFileCount: 0, dirtyPaths: [] },
    workload: {
      severity: 'normal',
      totals: {
        implementation: 0,
        review: 0,
        reviewRework: 0,
        ciFix: 0,
        fullQa: 0,
        recipe: 0,
        prepare: 0,
        devServer: 0,
        copilot: 1,
        total: 1,
      },
      hosts: [],
      policy: {
        singleton: true,
        automaticCancellation: false,
        automaticDispatch: false,
        automaticFanOut: false,
      },
    },
    lastDelivery: { id: 'del-1', state: 'idle', requestedAt: '2026-12-17T00:00:00.000Z' },
    updatedAt: '2026-12-17T00:00:00.000Z',
    dangerousLaunch: {
      fingerprint: 'fp-1',
      typedPhrase: 'RUN DANGEROUS COPILOT',
      warning: 'Dangerous mode grants unrestricted tool execution.',
      checkout: '/w',
      branch: 'main',
      head: 'abc',
      dirtyFileCount: 0,
      runner: 'pi',
      model: 'example/model',
      safetyTier: 'dangerous',
    },
  } satisfies CopilotRuntimeSession;
  let host: TerminalSplitViewHost | undefined;
  const settled = new Promise<void>((resolve) => {
    host = makeHost({
      _transportFilter: 'native',
      _copilotSession: copilot,
      _nativeSessions: [makeNative('n-copilot', { name: 'copilot-native' })],
      _sessionSearch: new SessionSearchController(
        { requestUpdate: resolve },
        async () => ({
          hits: [
            {
              sessionId: 'n-copilot',
              executionNodeId: 'node-a',
              updatedAt: '2026-12-17T00:00:00.000Z',
              matchReasons: ['pr' as const],
            },
          ],
          truncated: false,
          engine: 'fts5' as const,
          elapsedMs: 1,
        }),
        0,
      ),
    });
  });
  const target = host!;
  target._workerSearch = 'pr:77';
  assert.doesNotMatch(renderText(renderWorkerPanel(target)), /sessions-pinned-copilot/);
  target._sessionSearch.sync(target._workerSearch, target._showClosedNative);
  await settled;
  const html = renderText(renderWorkerPanel(target));
  assert.equal(html.match(/data-testid="sessions-pinned-copilot"/g)?.length, 1);
});

test('sessionGroup and sessionQuery restore from the URL before paint; group persists with defaults omitted', () => {
  const params = new URLSearchParams('sessionGroup=work&sessionQuery=repo%3Adeeeed%2Ffarmslot');
  const values = {
    get: <T>(field: ViewStateField<T>) => field.read(params),
    set: <T>(field: ViewStateField<T>, value: T) => field.write(params, value),
  };
  const host = makeHost();
  const [group, query] = sessionListViewBindings(host);
  assert.equal(group!.restore(values), true);
  assert.equal(query!.restore(values), true);
  assert.equal(host._sessionGroup, 'work');
  assert.equal(host._workerSearch, 'repo:deeeed/farmslot');
  host._sessionGroup = 'hierarchy';
  host._workerSearch = '';
  group!.persist(values);
  // Typing never pushes history: the query is written separately with replace.
  query!.persist(values);
  assert.equal(params.toString(), 'sessionQuery=repo%3Adeeeed%2Ffarmslot');
});
