import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type {
  CopilotRuntimeSession,
  NativeSessionInfo,
  RunListRow,
  SlotStatus,
  TmuxWorkerSummary,
} from '@farmslot/protocol';
import {
  createTmuxWorkerWatchItem,
  NATIVE_LIVENESS_QUIET_MAX_MS,
  type ViewStateField,
} from '@farmslot/protocol';

import { litBindings, litButtonClick, litText } from '../../../testing/lit-text.js';
import { SESSIONS_RAIL_KEY } from '../../../utils/terminal-split-storage.js';
import { encodeWorkerTerminalRef, RUN_PANES_KEY, WORKER_PANES_KEY } from '../split-view-model.js';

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
  { status?: string; pendingRequests?: unknown[]; lastEventAt?: string; events?: unknown[] }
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
          return data ? { status: data.status ?? 'ready', data } : undefined;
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

const { renderSessionsRail } = await import('./sessions-rail-renderers.js');
const { SessionSearchController, sessionListViewBindings } =
  await import('./session-tree-renderers.js');
const { buildSplitViewPanes, renderSplitViewGrid } = await import('./grid-renderers.js');
const { renderSplitViewToolbar } = await import('./stage-toolbar-renderers.js');
const { splitPaneKey } = await import('./session-identity.js');
const { createSplitViewDisplayBindings, loadSavedSplitView } =
  await import('./persistence-controller.js');
const { closeAllDisplayedPanes, handleSplitViewKeyDown, openSlotPane, toggleAttentionFilter } =
  await import('./pane-actions-controller.js');
const { handleRailSplitterKey, resetRailWidth, setRailCollapsed } =
  await import('./rail-controller.js');

/** The `@click` handler of the element whose `data-testid` binding is `testId`. */
function clickByTestId(tpl: unknown, testId: string): () => void {
  const visit = (value: unknown): (() => void) | undefined => {
    if (Array.isArray(value)) {
      for (const entry of value) {
        const found = visit(entry);
        if (found) return found;
      }
      return undefined;
    }
    if (!value || typeof value !== 'object' || !('strings' in value) || !('values' in value)) {
      return undefined;
    }
    const strings = value.strings as readonly string[];
    const values = value.values as readonly unknown[];
    const bound = values.findIndex(
      (value, index) => value === testId && strings[index]!.trimEnd().endsWith('data-testid='),
    );
    const literal = strings.findIndex((chunk) => chunk.includes(`data-testid="${testId}"`));
    const at = bound !== -1 ? bound + 1 : literal;
    if (at !== -1) {
      for (let index = at; index < values.length; index += 1) {
        if (strings[index]!.trimEnd().endsWith('@click=')) return values[index] as () => void;
      }
    }
    for (const nested of values) {
      const found = visit(nested);
      if (found) return found;
    }
    return undefined;
  };
  const handler = visit(expandRepeat(tpl));
  assert.ok(handler, `${testId} has a click handler`);
  return handler;
}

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
    _railWidth: 336,
    _railCollapsed: false,
    _railBoundsWidth: Number.POSITIVE_INFINITY,
    _showIdleShells: false,
    _foldedDirKeys: new Set<string>(),
    _focusedPane: null,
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
    renderRoot: { querySelectorAll: () => [] } as never,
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

test('the rail opens by default with view tabs, one compact filter bar, and directory rows', () => {
  stored.clear();
  mockSlots = [];
  mockNativeSnapshots.clear();

  const host = makeHost({
    _nativeSessions: [makeNative('n-1', { name: 'builder', state: 'running' })],
    _tmuxWorkers: [makeWorker('shell-1')],
  });

  const html = renderText(renderSessionsRail(host));
  assert.match(html, /data-testid="sessions-rail"/);
  assert.match(html, /data-testid="sessions-catalog-toggle"\s+aria-expanded="true"/);
  assert.match(html, /Sessions · 2/);
  assert.match(html, /data-testid="sessions-search"/);
  assert.match(html, /data-testid="sessions-source"/);
  assert.match(html, /Running 2/);
  assert.match(html, /data-testid="sessions-catalog-drawer"/);
  assert.match(html, /data-dir-view=hierarchy/);
  assert.match(html, /data-native-session=n-1/);
  assert.match(html, /data-session=shell-1/);
  assert.match(html, /role="separator"/);
  // The old two-strip catalog bar is gone.
  assert.doesNotMatch(html, /sessions-alert-strip|worker-filter-row|sessions-bar/);
});

test('search narrows rail rows and clearing it restores them', () => {
  stored.clear();
  mockSlots = [];
  mockNativeSnapshots.clear();

  const host = makeHost({
    _nativeSessions: [
      makeNative('n-alpha', { name: 'alpha-agent', cwd: '/workspace/alpha' }),
      makeNative('n-beta', { name: 'beta-agent', cwd: '/workspace/beta' }),
    ],
  });

  host._workerSearch = 'alpha';
  const searched = renderText(renderSessionsRail(host));
  assert.match(searched, /alpha-agent/);
  assert.doesNotMatch(searched, /beta-agent/);
  assert.match(searched, /Sessions · 1\/2/);

  host._workerSearch = '';
  const restored = renderText(renderSessionsRail(host));
  assert.match(restored, /alpha-agent/);
  assert.match(restored, /beta-agent/);
});

test('rail collapse and width persist across reloads, and the splitter keyboard clamps', () => {
  stored.clear();
  const host = makeHost();

  clickByTestId(renderSessionsRail(host), 'sessions-catalog-toggle')();
  assert.equal(host._railCollapsed, true);
  assert.deepEqual(JSON.parse(stored.get(SESSIONS_RAIL_KEY)!), { width: 336, collapsed: true });
  const collapsed = renderText(renderSessionsRail(host));
  assert.match(collapsed, /class="sessions-rail collapsed"/);
  assert.match(collapsed, /aria-expanded="false"/);
  assert.doesNotMatch(collapsed, /sessions-catalog-drawer|role="separator"/);

  const reloaded = makeHost();
  loadSavedSplitView(reloaded);
  assert.equal(reloaded._railCollapsed, true);
  setRailCollapsed(reloaded, false);

  const key = (k: string, shiftKey = false) => {
    let prevented = false;
    handleRailSplitterKey(reloaded, {
      key: k,
      shiftKey,
      preventDefault: () => {
        prevented = true;
      },
    });
    return prevented;
  };
  assert.equal(key('ArrowRight'), true);
  assert.equal(reloaded._railWidth, 352);
  key('ArrowLeft', true);
  assert.equal(reloaded._railWidth, 288);
  key('End');
  assert.equal(reloaded._railWidth, 560, 'End clamps to the max width');
  key('ArrowRight');
  assert.equal(reloaded._railWidth, 560, 'stepping past the max stays clamped');
  key('Home');
  assert.equal(reloaded._railWidth, 220);
  assert.equal(key('a'), false, 'other keys are left alone');
  resetRailWidth(reloaded);
  assert.equal(reloaded._railWidth, 336);
  key('ArrowRight');
  assert.match(renderText(renderSessionsRail(reloaded)), /aria-valuenow=352/);

  const again = makeHost();
  loadSavedSplitView(again);
  assert.deepEqual([again._railWidth, again._railCollapsed], [352, false]);

  // A narrower Sessions container (side nav open) bounds the rail, its keys and ARIA alike.
  again._railBoundsWidth = 640;
  const bounded = renderText(renderSessionsRail(again));
  assert.match(bounded, /aria-valuenow=280/);
  assert.match(bounded, /aria-valuemax=280/);
  handleRailSplitterKey(again, { key: 'End', shiftKey: false, preventDefault: () => {} });
  assert.equal(again._railWidth, 280, 'End stops where the stage keeps its minimum width');
});

test('the collapsed rail still surfaces untiled alerts, and state pills filter the open rail', () => {
  stored.clear();
  mockSlots = [makeSlot('node-a-1', { currentRunId: 'run-blocked' })];
  mockNativeSnapshots.clear();
  mockNativeSnapshots.set('node-a:n-stale', {
    lastEventAt: new Date(BASE_NOW_MS - NATIVE_LIVENESS_QUIET_MAX_MS - 120_000).toISOString(),
  });

  const host = makeHost({
    _railCollapsed: true,
    _nativeSessions: [
      makeNative('n-wait', {
        name: 'agent-wait',
        state: 'waiting',
        pendingRequestSince: '2026-12-07T11:59:00.000Z',
      }),
      makeNative('n-stale', { name: 'agent-stale', state: 'running' }),
      makeNative('n-ok', { name: 'agent-ok', state: 'running' }),
    ],
    _runs: [
      makeRun('run-blocked', { slotId: 'node-a-1', status: 'blocked', ticketOrPr: 'TASK-99' }),
    ],
  });

  const collapsedTpl = renderSessionsRail(host);
  const collapsedHtml = renderText(collapsedTpl);
  assert.match(collapsedHtml, /class="rail-strip-count needs-input"[^>]*>2</);
  const titles = renderBindings(collapsedTpl, 'data-tooltip=') as string[];
  assert.ok(
    titles.some((title) => title.startsWith('agent-wait') && title.endsWith('(click to tile)')),
  );
  assert.ok(titles.some((title) => title.startsWith('node-a-1 (TASK-99)')));
  assert.ok(titles.some((title) => title.startsWith('agent-stale')));

  // Clicking an alert tiles the session inline: the expand toggle is the first click binding.
  const clickHandlers = renderBindings(collapsedTpl, '@click=') as Array<() => void>;
  clickHandlers[1]!();
  assert.equal(host._selectedNativeSessions.length, 1);
  assert.equal(host._selectedNativeSessions[0]?.sessionId, 'n-wait');

  host._railCollapsed = false;
  clickByTestId(renderSessionsRail(host), 'sessions-chip-needs-input')();
  assert.equal(host._attentionFilter, 'needs-input');
  const needsInputHtml = renderText(renderSessionsRail(host));
  assert.match(needsInputHtml, /agent-wait/);
  assert.match(needsInputHtml, /TASK-99/);
  assert.match(needsInputHtml, /data-attention-run=run-blocked/);
  assert.doesNotMatch(needsInputHtml, /agent-ok/);
  assert.doesNotMatch(needsInputHtml, /agent-stale/);

  toggleAttentionFilter(host, 'stalled');
  const stalledHtml = renderText(renderSessionsRail(host));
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
      makeNative('n-wait', {
        name: 'agent-wait',
        state: 'waiting',
        pendingRequestSince: '2026-12-07T11:59:00.000Z',
      }),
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
  const press = (name: string) =>
    clickByTestId(renderSessionsRail(host), `sessions-chip-${name}`)();
  const shown = () => {
    const html = renderText(renderSessionsRail(host));
    return ['run', 'wait', 'idle', 'closed'].filter((id) => html.includes(`agent-${id}`));
  };

  const bar = renderText(renderSessionsRail(host));
  assert.match(bar, /Running 1\b/);
  assert.match(bar, /Active 2\b/);
  assert.match(bar, /Idle 1\b/);

  press('running');
  assert.deepEqual(shown(), ['run']);
  press('active');
  assert.deepEqual(shown(), ['run', 'wait']);
  host._workerSearch = 'state:active agent-wait';
  assert.deepEqual(shown(), ['wait']);
  host._workerSearch = '';
  press('idle');
  assert.deepEqual(shown(), ['idle']);
  assert.doesNotMatch(renderText(renderSessionsRail(host)), /gone-pane/, 'a gone pane is not idle');
  assert.match(renderText(renderSessionsRail(host)), /Sessions · 1\//);

  // The last idle session leaves: the pressed pill stays so the filter can be cleared.
  host._nativeSessions = host._nativeSessions.filter((session) => session.id !== 'n-idle');
  press('idle');
  assert.equal(host._attentionFilter, 'all');
  assert.doesNotMatch(renderText(renderSessionsRail(host)), /sessions-chip-idle/);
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
    _nativeSessions: [
      makeNative('n-wait', {
        name: 'agent-wait',
        state: 'waiting',
        pendingRequestSince: '2026-12-07T11:59:00.000Z',
      }),
    ],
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

test('closed/failed native sessions never inflate Needs input, transport filter is preserved, read errors surface on the filter bar, and openSlotPane drops empty placeholders', () => {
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
      makeNative('n-live-wait', {
        name: 'live-wait',
        state: 'waiting',
        pendingRequestSince: '2026-12-07T11:59:00.000Z',
      }),
    ],
    _layout: '2x1',
    _selectedSlots: ['', ''],
    _selectedNativeSessions: [{ sessionId: 'n-live-wait', executionNodeId: 'node-a' }],
  });

  const tmuxOnly = renderText(renderSessionsRail(host));
  assert.match(tmuxOnly, /Needs input 1\b/, 'closed/failed sessions must not inflate Needs input');
  assert.match(tmuxOnly, /data-testid="sessions-bar-error"/);
  assert.doesNotMatch(tmuxOnly, /live-wait/, 'the tmux source hides chat rows');

  // Attention filter surfaces native session without mutating saved tmux transport preference
  toggleAttentionFilter(host, 'needs-input');
  assert.equal(host._transportFilter, 'tmux');
  const filteredHtml = renderText(renderSessionsRail(host));
  assert.match(filteredHtml, /live-wait/);
  assert.doesNotMatch(filteredHtml, /dead-failed/);
  assert.doesNotMatch(filteredHtml, /dead-closed/);

  // openSlotPane drops empty '' placeholders rather than evicting real native panes
  openSlotPane(host, 'node-a-1');
  assert.deepEqual(host._selectedSlots, ['node-a-1']);
  assert.equal(host._selectedNativeSessions.length, 1);
});

test('collapsed rail alerts carry full reasons in their tooltips without repeating the label', () => {
  stored.clear();
  mockSlots = [makeSlot('node-a-1', { currentRunId: 'run-decision' })];
  mockNativeSnapshots.clear();
  mockNativeSnapshots.set('node-a:n-approve', {
    pendingRequests: [{ request: { id: 'req-1' } }],
  });

  const longDecisionTitle =
    'Approve pull request #415 after verifying all release checklist assertions';
  const host = makeHost({
    _railCollapsed: true,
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

  const tpl = renderSessionsRail(host);
  const titles = renderBindings(tpl, 'data-tooltip=') as string[];
  assert.ok(
    titles.includes(
      'agent-1 (claude · sonnet) · Needs approval — 1 pending request (click to tile)',
    ),
  );
  // Duplicate detail matching label is omitted instead of rendering "Stalled — Stalled".
  assert.ok(titles.every((title) => !title.includes('Stalled — Stalled')));

  assert.ok(
    titles.some((title) => title.includes(longDecisionTitle) && title.includes('(click to tile)')),
    'tooltip should include the full untruncated decision reason',
  );
});

test('an ended or unobserved saved terminal says which it is and closes from its body or its bar', () => {
  const ended = { nodeId: 'node-a', session: 'gone', target: '%1' };
  const live = { nodeId: 'node-a', session: 'live', target: '%2' };
  const hostWith = (
    node: { connected: boolean; ok: boolean },
    status = 'ready',
    nodeId = 'node-a',
  ) =>
    makeHost({
      _selectedWorkers: [ended, live],
      _workerSessions: new Set([encodeWorkerTerminalRef(live)]),
      _workerObservation: {
        status,
        data: { observedAt: 1, nodes: [{ nodeId, workers: [], ...node }], workers: [] },
      } as never,
      _expandedPane: 'worker:node-a:%1',
    });
  const grid = (host: TerminalSplitViewHost) =>
    expandRepeat(renderSplitViewGrid(host, buildSplitViewPanes(host)));

  const answered = { connected: true, ok: true };
  assert.match(renderText(grid(hostWith(answered))), /Terminal session ended\./);
  for (const host of [
    hostWith({ connected: false, ok: false }),
    hostWith({ connected: true, ok: false }),
    hostWith(answered, 'stale'),
    hostWith(answered, 'ready', 'node-b'),
  ]) {
    const waiting = renderText(grid(host));
    assert.match(waiting, /Waiting for current worker inventory…/);
    assert.doesNotMatch(waiting, /Terminal session ended/);
  }

  for (const testId of ['worker-pane-close', 'pane-arrange-close']) {
    stored.clear();
    const host = hostWith(answered);
    const tpl = grid(host);
    // The live tile keeps only the close button of its own <terminal-view>.
    assert.equal(renderText(tpl).split(`data-testid="${testId}"`).length - 1, 1, testId);
    litButtonClick(tpl, testId)?.();
    assert.deepEqual(host._selectedWorkers, [live], testId);
    assert.equal(host._expandedPane, null);
    assert.deepEqual(JSON.parse(stored.get(WORKER_PANES_KEY)!), [live]);
  }

  const other = hostWith(answered);
  other._expandedPane = 'worker:node-a:%2';
  litButtonClick(grid(other), 'worker-pane-close')?.();
  assert.equal(other._expandedPane, 'worker:node-a:%2', 'another expanded pane stays expanded');
});

test('a run without its worktree and an empty slot also close from the bar', () => {
  stored.clear();
  const host = makeHost({ _selectedRuns: ['run-gone'], _selectedSlots: ['', 'node-a-1'] });
  const close = () =>
    litButtonClick(
      expandRepeat(renderSplitViewGrid(host, buildSplitViewPanes(host))),
      'pane-arrange-close',
    );
  close()?.();
  assert.deepEqual([host._selectedRuns, host._selectedSlots], [[], ['', 'node-a-1']]);
  assert.deepEqual(JSON.parse(stored.get(RUN_PANES_KEY)!), []);
  close()?.();
  assert.deepEqual(host._selectedSlots, ['node-a-1']);
  assert.equal(close(), undefined, 'a slot with its terminal has no second close button');
});

test('toolbar Clear grid button and Alt+Shift+W shortcut clear all displayed panes without destructive styling', () => {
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
  assert.match(toolbarHtml, /Clear grid \(4\)/);
  assert.doesNotMatch(toolbarHtml, /class="layout-btn danger"/);
  assert.match(
    toolbarHtml,
    /data-tooltip="Clear all panes from grid, keeps sessions running \(Alt\+Shift\+W\)"/,
  );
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
  };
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
  };
  assert.equal(handleSplitViewKeyDown(host, macOptionShiftW), true);
  assert.equal(prevented, true);
  assert.deepEqual(host._selectedSlots, []);
  assert.deepEqual(host._selectedRuns, []);

  // Second press with 0 panes is a no-op.
  assert.equal(handleSplitViewKeyDown(host, macOptionShiftW), false);
});

test('Tree, Repo, PR / Work and Flat lay the same sessions out four distinct ways', () => {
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
    _workerPaneFilter: 'all',
    _runs: [makeRun('run-pr', { project: 'farmslot', ticketOrPr: 'deeeed/farmslot#3012' })],
    _tmuxWorkers: [makeWorker('pr-terminal', { linkedRunId: 'run-pr', branch: 'feat/pr-3012' })],
    _nativeSessions: [
      makeNative(parentId, { name: 'lead', workLinks: links }),
      makeNative('child-a', {
        name: 'lane-a',
        state: 'waiting',
        pendingRequestSince: '2026-12-07T11:59:00.000Z',
        hierarchy: { parentSessionId: parentId, parentExecutionNodeId: 'node-a' },
      }),
      makeNative('orphan', {
        name: 'orphan-lane',
        hierarchy: { parentSessionId: 'gone-parent', parentExecutionNodeId: 'node-a' },
      }),
    ],
  });

  const tree = renderText(renderSessionsRail(host));
  assert.match(tree, /data-testid=sessions-group-hierarchy[^>]*>\s*Tree/);
  assert.match(tree, /data-dir-view=hierarchy/);
  // A real nested hierarchy: the lane renders inside its parent's children block.
  assert.match(
    tree,
    /data-session-key=node-a\/1111[^]*?class="dir-tree-children"[^]*?data-session-key=node-a\/child-a\s+data-session-depth=1\s/,
  );
  assert.match(
    tree,
    /data-testid="session-tree-rollup"[^>]*data-tooltip=1 lane · 2\/2 active · 1 need input[^>]*>2\/2</,
  );
  assert.match(
    tree,
    /data-session-key=node-a\/orphan\s+data-session-depth=0\s+data-promoted-from=node-a\/gone-parent/,
  );
  assert.doesNotMatch(tree, /class="dir-group/);

  // Folding the parent hides its lanes; unfolding brings them back.
  clickByTestId(renderSessionsRail(host), 'session-tree-toggle')();
  const folded = renderText(renderSessionsRail(host));
  assert.match(
    folded,
    /data-testid="session-tree-toggle"[^>]*aria-expanded=false|aria-expanded=false[^>]*data-testid="session-tree-toggle"/,
  );
  assert.doesNotMatch(folded, /lane-a/);
  clickByTestId(renderSessionsRail(host), 'session-tree-toggle')();
  assert.match(renderText(renderSessionsRail(host)), /lane-a/);

  host._sessionGroup = 'project';
  const repo = renderText(renderSessionsRail(host));
  assert.match(repo, /data-dir-view=project/);
  // The run's terminal shares the sole linked PR repo (`deeeed/farmslot`) with the chat.
  assert.match(
    repo,
    /data-session-group=repo:deeeed\/farmslot[^]*?class="dir-group-name">deeeed\/farmslot<[^]*?2 sessions<[^]*?class="dir-pill">feat\/pr-3012</,
  );
  assert.match(repo, /data-session-group=none[^]*?>No repo</);
  assert.doesNotMatch(repo, /dir-tree-children|data-session-depth=1\s/);

  host._sessionGroup = 'work';
  const work = renderText(renderSessionsRail(host));
  assert.match(work, /data-dir-view=work/);
  // The run's terminal joins the chat that links the same PR.
  assert.match(
    work,
    /data-session-group=pr:github.com\/deeeed\/farmslot#3012[^]*?2\/2 active[^]*?data-native-session=1111[^]*?data-session=pr-terminal[^]*?<\/section>/,
  );
  assert.match(work, /class="dir-group unlinked"\s+data-session-group=none[^]*?No linked work/);
  assert.doesNotMatch(work, /data-session-depth=1\s/);

  host._sessionGroup = 'flat';
  const flat = renderText(renderSessionsRail(host));
  assert.match(flat, /data-dir-view=flat[^]*?class="dir-flat"/);
  assert.doesNotMatch(flat, /dir-group|dir-tree-children|session-tree-rollup/);
  assert.equal(flat.match(/class="dir-row-main"/g)?.length, 4);
});

test('Hide idle shells starts on, counts what it hides, and reveals them in one click', () => {
  stored.clear();
  mockSlots = [];
  mockNativeSnapshots.clear();
  const idleStatus = {
    label: 'zsh',
    source: 'tmux' as const,
    confidence: 'medium' as const,
    state: 'idle' as const,
    attentionReason: 'idle' as const,
  };
  const pane = (session: string, target: string, overrides: Partial<TmuxWorkerSummary> = {}) =>
    makeWorker(session, {
      ref: { nodeId: 'node-a', session, target, window: '0', pane: '0' },
      status: idleStatus,
      command: 'zsh',
      ...overrides,
    });
  const host = makeHost({
    _workerPaneFilter: 'all',
    _tmuxWorkers: [
      makeWorker('busy-shell', {
        ref: { nodeId: 'node-a', session: 'busy-shell', target: '%1', window: '0', pane: '0' },
      }),
      pane('idle-shell', '%2', { command: '-zsh' }),
      pane('idle-tiled', '%3'),
      pane('idle-starred', '%4'),
      // Idle by status, but not a bare shell: an editor, an unknown process, a run's pane.
      pane('idle-editor', '%5', { command: 'nvim' }),
      pane('idle-unknown', '%6', { command: undefined }),
      pane('idle-run', '%7', { linkedRunId: 'run-x' }),
      // A shell whose activity is unknown (or unreported) is not known to be idle.
      pane('shell-unknown', '%8', {
        status: { ...idleStatus, state: 'unknown', attentionReason: undefined },
      }),
      pane('shell-unread', '%9', { status: { label: 'zsh', source: 'tmux', confidence: 'low' } }),
      // tmux reports a bare prompt as waiting with a "zsh in tmux" label: positive idle evidence.
      pane('shell-prompt', '%10', {
        status: { label: 'zsh in tmux', source: 'tmux', confidence: 'medium', state: 'waiting' },
      }),
    ],
    // Tiled through a linked session that shares the pane: same node and pane target.
    _selectedWorkers: [
      { nodeId: 'node-a', session: 'linked-view', target: '%3', window: '0', pane: '0' },
    ],
  });
  const starred = host._tmuxWorkers[3]!;
  host._workerWatchItems = [
    { ...createTmuxWorkerWatchItem(starred), id: encodeWorkerTerminalRef(starred.ref) },
  ];
  const rows = (html: string) => [...html.matchAll(/data-session=([\w-]+)/g)].map(([, id]) => id);

  const hidden = renderText(renderSessionsRail(host));
  assert.equal(host._showIdleShells, false, 'Hide idle shells is on by default');
  assert.match(hidden, /Hide idle shells <span class="rail-count">2<\/span>/);
  assert.deepEqual(rows(hidden).sort(), [
    'busy-shell',
    'idle-editor',
    'idle-run',
    'idle-starred',
    'idle-tiled',
    'idle-unknown',
    'shell-unknown',
    'shell-unread',
  ]);
  assert.match(hidden, /2 idle\s+shells hidden · Show/);
  assert.match(hidden, /Sessions · 8\/10/, 'the count reports rows shown, not rows matched');

  host._workerSearch = 'idle-shell';
  const searched = renderText(renderSessionsRail(host));
  assert.deepEqual(rows(searched), ['idle-shell'], 'a search finds a hidden idle shell');
  assert.match(searched, /Sessions · 1\/10/);
  assert.equal(host._showIdleShells, false, 'searching leaves the saved choice alone');
  host._workerSearch = '';

  clickByTestId(renderSessionsRail(host), 'sessions-show-idle-shells')();
  assert.equal(host._showIdleShells, true);
  const shown = renderText(renderSessionsRail(host));
  assert.deepEqual(rows(shown).sort(), [
    'busy-shell',
    'idle-editor',
    'idle-run',
    'idle-shell',
    'idle-starred',
    'idle-tiled',
    'idle-unknown',
    'shell-prompt',
    'shell-unknown',
    'shell-unread',
  ]);
  assert.match(shown, /Sessions · 10(?!\/)/);

  // Starred sessions whose pane is gone count in the total as well as in the shown rows.
  const gone = (session: string) => ({
    ...createTmuxWorkerWatchItem(
      makeWorker(session, {
        ref: { nodeId: 'node-a', session, target: `%9${session.length}`, window: '0', pane: '0' },
      }),
    ),
    id: `node-a:${session}`,
  });
  const counted = makeHost({
    _workerPaneFilter: 'all',
    _tmuxWorkers: [pane('lone-shell', '%2')],
  });
  counted._workerWatchItems = [gone('gone-a'), gone('gone-bb')];
  assert.match(renderText(renderSessionsRail(counted)), /Sessions · 2\/3/);
  assert.doesNotMatch(shown, /sessions-show-idle-shells/);

  // The toggle is URL state: `panels=sessions-idle-shells` when shown, omitted at the default.
  const params = new URLSearchParams();
  const values = {
    get: <T>(field: ViewStateField<T>) => field.read(params),
    set: <T>(field: ViewStateField<T>, value: T) => field.write(params, value),
  };
  const [, idleBinding] = createSplitViewDisplayBindings(host);
  idleBinding!.persist(values);
  assert.equal(params.get('panels'), 'sessions-idle-shells');
  clickByTestId(renderSessionsRail(host), 'sessions-hide-idle-shells')();
  assert.equal(host._showIdleShells, false);
  idleBinding!.persist(values);
  assert.equal(params.toString(), '');
  const restored = makeHost();
  const [, restoreBinding] = createSplitViewDisplayBindings(restored);
  params.set('panels', 'sessions-idle-shells');
  assert.equal(restoreBinding!.restore(values), true);
  assert.equal(restored._showIdleShells, true);
});

test('only the focused tile shows Quick Asks and tmux helpers; others stay quiet', () => {
  stored.clear();
  mockSlots = [];
  mockNativeSnapshots.clear();
  const host = makeHost({
    _layout: '2x2',
    _selectedNativeSessions: [
      { sessionId: 'n-a', executionNodeId: 'node-a' },
      { sessionId: 'n-b', executionNodeId: 'node-a' },
    ],
    _selectedWorkers: [
      { nodeId: 'node-a', session: 'shell', target: '%1', window: '0', pane: '0' },
    ],
    _workerSessions: new Set(['{"nodeId":"node-a","session":"shell","target":"%1"}']),
    _nativeSessions: [makeNative('n-a', { name: 'a' }), makeNative('n-b', { name: 'b' })],
  });
  const render = () => renderSplitViewGrid(host, buildSplitViewPanes(host));
  const quiet = () => ({
    chat: renderBindings(render(), '?hideQuickAsks=') as boolean[],
    terminal: renderBindings(render(), '.quietChrome=') as boolean[],
    focused: [...renderText(render()).matchAll(/data-pane-focused=(\w+)/g)].map(([, v]) => v),
  });

  // Nothing clicked yet: the first tile is the focused one.
  assert.deepEqual(quiet(), {
    chat: [false, true],
    terminal: [true],
    focused: ['true', 'false', 'false'],
  });

  // Pointer or keyboard focus on another tile moves the chrome there.
  const focusHandlers = renderBindings(render(), '@focusin=') as Array<() => void>;
  focusHandlers[2]!();
  assert.match(host._focusedPane ?? '', /^worker:/);
  assert.deepEqual(quiet(), {
    chat: [true, true],
    terminal: [false],
    focused: ['false', 'false', 'true'],
  });
  (renderBindings(render(), '@pointerdown=') as Array<() => void>)[1]!();
  assert.deepEqual(quiet().chat, [true, false]);

  // An expanded tile always owns the chrome.
  host._expandedPane = splitPaneKey(buildSplitViewPanes(host).panes[0]!);
  assert.deepEqual(quiet().chat, [false, true]);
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
    return renderText(renderSessionsRail(host));
  };
  return { host, requests, search };
}

test('#sessions search keeps native.session.search hits that local text would miss', async () => {
  const { host, requests, search } = searchHost(
    ['n-hit'],
    [makeNative('n-hit', { name: 'lane-hit' }), makeNative('n-miss', { name: 'lane-miss' })],
  );
  host._workerSearch = 'pr:3012';
  assert.doesNotMatch(renderText(renderSessionsRail(host)), /lane-hit/);
  const html = await search('pr:3012');
  assert.deepEqual(requests, ['pr:3012 state:active']);
  assert.match(html, /lane-hit/);
  assert.match(html, /data-testid="session-match-cue"[^>]*>\s*Matched linked PR/);
  assert.doesNotMatch(html, /lane-miss/);
  // A new query drops the old answer at once, before its own debounce or reply.
  host._workerSearch = 'pr:9999';
  host._sessionSearch.sync('pr:9999', false);
  assert.equal(host._sessionSearch.answer, null);
  assert.doesNotMatch(renderText(renderSessionsRail(host)), /lane-hit/);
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
  assert.doesNotMatch(renderText(renderSessionsRail(target)), /sessions-pinned-copilot/);
  target._sessionSearch.sync(target._workerSearch, target._showClosedNative);
  await settled;
  const html = renderText(renderSessionsRail(target));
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

test('sessions chrome uses compact chat/tmux icons, single-row pane actions, + Terminal shortcut, and fast non-stacking tooltips', () => {
  stored.clear();
  mockSlots = [];
  mockNativeSnapshots.clear();
  const host = makeHost({
    _layout: '2x2',
    _availableSlots: ['node-a-1'],
    _selectedNativeSessions: [
      { sessionId: 'n-chat', executionNodeId: 'node-a' },
      { sessionId: 'n-two', executionNodeId: 'node-a' },
    ],
    _selectedWorkers: [
      { nodeId: 'node-a', session: 'dev-shell', target: '%1', window: '0', pane: '0' },
    ],
    _workerSessions: new Set(['{"nodeId":"node-a","session":"dev-shell","target":"%1"}']),
    _nativeSessions: [
      makeNative('n-chat', { name: 'alpha-chat', state: 'running' }),
      makeNative('n-two', { name: 'beta-chat', state: 'idle' }),
    ],
    _tmuxWorkers: [makeWorker('dev-shell')],
  });

  // 1. Rail replaces repeated CHAT / TMUX text pills with compact SVG icons + fast tooltips.
  const railHtml = renderText(renderSessionsRail(host));
  assert.match(
    railHtml,
    /class="dir-kind dir-kind-icon chat"[^>]*data-tooltip="Native chat session"/,
  );
  assert.match(railHtml, /class=chat-glyph/);
  assert.match(
    railHtml,
    /class="dir-kind dir-kind-icon tmux"[^>]*data-tooltip="CLI terminal \(tmux\) session"/,
  );
  assert.match(railHtml, /class=terminal-glyph/);
  assert.doesNotMatch(railHtml, /class="dir-kind chat">chat</);
  assert.doesNotMatch(railHtml, /class="dir-kind tmux">tmux</);
  assert.match(
    railHtml,
    /data-testid=sessions-chip-running[^>]*aria-label=Running 2:/,
    'filter pills preserve visible label and count in aria-label',
  );

  // 2. Stage toolbar includes direct + Terminal shortcut and fast tooltips on every control.
  const built = buildSplitViewPanes(host);
  const toolbarHtml = renderText(
    renderSplitViewToolbar(host, built.slotsToShow, built.allPanes.length, built.max),
  );
  assert.match(
    toolbarHtml,
    /data-testid="terminal-new-tmux"[^>]*href="#terminal\?view=new&transport=tmux"[^>]*data-tooltip="Open a new CLI terminal session"[^>]*>\s*<svg[\s\S]*?\+ Terminal/,
  );
  for (const tooltip of [
    'Open a new native chat session',
    'Open a new CLI terminal session',
    'View all runs in the run list',
    'Add a slot terminal pane',
    'Tile currently active run slots',
    'Tile your pinned workspaces and sessions',
    'Tile your starred tmux watchlist',
    'Open unified Sessions Workbench',
    'Clear all panes from grid, keeps sessions running (Alt+Shift+W)',
    'Auto grid layout',
    '1x1 single pane layout',
    '2x1 side-by-side layout',
    '2x2 four-pane grid',
    '3x2 six-pane grid',
    '4x2 eight-pane grid',
  ]) {
    assert.ok(
      toolbarHtml.includes(`data-tooltip="${tooltip}"`) ||
        toolbarHtml.includes(`data-tooltip=${tooltip}`),
      `missing toolbar tooltip: ${tooltip}`,
    );
  }
  assert.doesNotMatch(
    toolbarHtml,
    /\btitle=/,
    'toolbar controls with data-tooltip must not stack native title',
  );

  // 3. Native pane headers use compact icons, compact pin, compact ↗ Open full, and neutral × hide.
  const gridHtml = renderText(renderSplitViewGrid(host, { panes: built.panes }));
  assert.match(
    gridHtml,
    /class="session-kind-badge native icon-only"[^>]*data-tooltip="Native chat session"[^>]*><svg/,
  );
  assert.match(
    gridHtml,
    /class="session-kind-badge tmux icon-only"[^>]*data-tooltip="?CLI terminal \(tmux\) pane"?[^>]*><svg/,
  );
  assert.match(gridHtml, /<workspace-pin\s+compact\s+tooltipPos="bottom-end"/);
  assert.match(
    gridHtml,
    /class="worker-chip-btn pane-icon-btn"[^>]*data-tooltip="Open full conversation"[^>]*>↗</,
  );
  assert.match(
    gridHtml,
    /class="worker-chip-btn pane-icon-btn"[^>]*data-remove-native-pane=n-chat[^>]*data-tooltip="Hide pane from grid \(keeps session running\)"[^>]*>\s*×\s*</,
  );
  assert.doesNotMatch(
    gridHtml,
    /worker-chip-btn danger/,
    'hide pane button must be neutral, not .danger',
  );
  assert.doesNotMatch(
    gridHtml,
    />Remove</,
    'pane header must use neutral × hide instead of Remove',
  );
});

test('Repo view keeps one row per session with +N repos tooltip pill and PR / Work shows +N PR stack count', () => {
  stored.clear();
  mockSlots = [];
  mockNativeSnapshots.clear();
  const pr = (repo: string, number: number) => ({
    host: 'github.com',
    repo,
    number,
    url: `https://github.com/${repo}/pull/${number}`,
    source: 'auto' as const,
    attachedAt: '2026-12-21T00:00:00.000Z',
  });
  const host = makeHost({
    _sessionGroup: 'project',
    _nativeSessions: [
      makeNative('n-multi', {
        name: 'cross-repo-lead',
        workLinks: {
          repo: 'deeeed/farmslot',
          branch: 'feat/stack',
          prs: [pr('deeeed/farmslot', 10), pr('MetaMask/core', 20), pr('MetaMask/mobile', 30)],
          tickets: [],
          runIds: [],
          dropIds: [],
        },
        secondaryRepos: ['MetaMask/core', 'MetaMask/mobile'],
      }),
      makeNative('n-single', {
        name: 'single-pr-lane',
        workLinks: {
          prs: [pr('MetaMask/core', 99)],
          tickets: [],
          runIds: [],
          dropIds: [],
        },
      }),
    ],
  });

  const repoTpl = renderSessionsRail(host);
  const repoHtml = renderText(repoTpl);
  // Single row per session in Repo view with exact unique counts.
  assert.equal((repoHtml.match(/data-native-session=n-multi/g) ?? []).length, 1);
  assert.equal((repoHtml.match(/data-native-session=n-single/g) ?? []).length, 1);
  assert.match(
    repoHtml,
    /data-session-group=repo:deeeed\/farmslot[^]*?class="dir-count">1 session</,
  );
  assert.match(repoHtml, /data-session-group=repo:metamask\/core[^]*?class="dir-count">1 session</);
  // Multi-repo pill + full-list tooltip on cross-repo session only.
  assert.match(
    repoHtml,
    /data-testid=session-multi-repo-pill[^>]*data-tooltip=Repos: deeeed\/farmslot, MetaMask\/core, MetaMask\/mobile[^>]*>\+2 repos</,
  );
  assert.equal((repoHtml.match(/data-testid=session-multi-repo-pill/g) ?? []).length, 1);
  assert.doesNotMatch(repoHtml, /data-testid=session-pr-stack-pill/);

  // PR / Work view renders +2 PRs stack count indicator for the 3-PR session and omits it for single-PR.
  host._sessionGroup = 'work';
  const workHtml = renderText(renderSessionsRail(host));
  assert.match(
    workHtml,
    /data-testid=session-pr-stack-pill[^>]*data-tooltip=PRs \(3\): deeeed\/farmslot#10, MetaMask\/core#20, MetaMask\/mobile#30[^>]*>\+2 PRs</,
  );
  assert.equal((workHtml.match(/data-testid=session-pr-stack-pill/g) ?? []).length, 1);
});

test('a live chat row shows its Observable Work strip, a plain or closed one adds nothing', () => {
  stored.clear();
  mockSlots = [];
  mockNativeSnapshots.clear();
  const observableWork = {
    id: 'e'.repeat(32),
    title: 'Lane task',
    state: 'running' as const,
    done: 1,
    total: 2,
    verifiedPass: false,
    updatedAt: 1_797_900_000_000,
  };
  const strips = (session: NativeSessionInfo) => {
    const rail = renderSessionsRail(
      makeHost({ _nativeSessions: [session], _showClosedNative: true }),
    );
    assert.match(renderText(rail), /data-native-session=n-1/);
    return renderBindings(rail, '.work=');
  };
  assert.deepEqual(strips(makeNative('n-1', { observableWork })), [observableWork]);
  assert.deepEqual(strips(makeNative('n-1')), []);
  assert.deepEqual(strips(makeNative('n-1', { observableWork, state: 'closed' })), []);
});

test('a stale detached conversation snapshot with an old approval never overrides fresh queued inventory', () => {
  stored.clear();
  mockSlots = [];
  mockNativeSnapshots.clear();
  mockNativeSnapshots.set('node-a:n-stale-approval', {
    status: 'stale',
    pendingRequests: [{ request: { id: 'req-old' } }],
  });
  const host = makeHost({
    _nativeSessions: [
      makeNative('n-stale-approval', {
        name: 'resolved-elsewhere',
        state: 'waiting',
        queuedCount: 1,
      }),
    ],
  });
  const html = renderText(renderSessionsRail(host));
  assert.doesNotMatch(html, /Needs input 1|Needs approval/);
  assert.match(html, /Running 1\b/);
});
