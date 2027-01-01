import assert from 'node:assert/strict';
import test from 'node:test';

import {
  normalizeWorkbenchListParams,
  type TmuxWorkerSummary,
  WORKBENCH_FACETS,
  WORKBENCH_TITLE_MAX_CHARS,
  type WorkbenchListParams,
} from '@farmslot/protocol';

import { buildWorkbenchProjection } from './projection.js';
import { queryWorkbenchProjection } from './query.js';
import type { WorkbenchProjectionSnapshot } from './types.js';

const AT = Date.parse('2026-12-18T10:00:00.000Z');

type PaneOverrides = Partial<Omit<TmuxWorkerSummary, 'status' | 'ref'>> & {
  status?: Partial<TmuxWorkerSummary['status']>;
  windowName?: string;
};

/** An idle `zsh` prompt unless told otherwise. */
function pane(session: string, index: number, overrides: PaneOverrides = {}): TmuxWorkerSummary {
  const { status, windowName, ...fields } = overrides;
  return {
    ref: {
      nodeId: 'macpro',
      session,
      window: '0',
      pane: String(index),
      target: `${session}:0.${index}`,
      ...(windowName ? { windowName } : {}),
    },
    command: 'zsh',
    active: false,
    dead: false,
    lastChangedAt: AT,
    status: { label: 'zsh', source: 'tmux', confidence: 'medium', state: 'idle', ...status },
    ...fields,
  };
}

const working = { label: 'working', source: 'hook', state: 'active' } as const;

function project(workers: TmuxWorkerSummary[]): WorkbenchProjectionSnapshot {
  return buildWorkbenchProjection({
    revision: 'r1',
    runs: [],
    sessionLinks: [],
    liveNativeSessions: [],
    copilotSession: null,
    tmux: { workers, nodes: new Map() },
    capabilitySnapshot: { version: 1, leases: [], proofPlans: {}, events: [] },
    prMonitors: [],
    slots: [],
    scope: { callerAuthorized: true },
  });
}

function list(snapshot: WorkbenchProjectionSnapshot, params: WorkbenchListParams) {
  const parsed = normalizeWorkbenchListParams(params);
  assert.ok(parsed.ok);
  const result = queryWorkbenchProjection(snapshot, parsed.value);
  assert.ok(!('invalidCursor' in result) && !result.stale);
  return result;
}

const names = (snapshot: WorkbenchProjectionSnapshot, params: WorkbenchListParams) =>
  list(snapshot, params)
    .rows.map(({ ref }) => (ref.entity === 'terminal' ? ref.tmuxSession : ref.entity))
    .sort();

function only(workers: TmuxWorkerSummary[]) {
  const { items } = project(workers);
  assert.equal(items.length, 1);
  return items[0]!;
}

test('a session is one row from all its panes, and an unfocused first pane does not close it', () => {
  const { record, searchMeta, idleShell } = only([
    pane('demo', 0, { cwd: '/w/logs', lastChangedAt: AT + 9000, linkedSlotId: 'slot-1' }),
    pane('demo', 1, {
      command: 'node',
      title: 'Fix the login page',
      branch: 'fix/login',
      windowName: 'agent',
      status: working,
    }),
  ]);
  assert.equal(searchMeta.stateBucket, 'active');
  assert.equal(record.title, 'demo · Fix the login page');
  assert.equal(record.executionCount, 2);
  assert.equal(record.updatedAt, new Date(AT + 9000).toISOString());
  assert.deepEqual(record.workspace, { slotId: 'slot-1', branch: 'fix/login' });
  assert.deepEqual(record.current, {
    transport: 'tmux',
    executionNodeId: 'macpro',
    tmuxSession: 'demo',
    tmuxTarget: 'demo:0.1',
    tmuxWindow: '0',
    tmuxPane: '1',
    state: 'active',
  });
  assert.equal(idleShell, false);
  assert.equal(searchMeta.branch, 'fix/login');
  assert.deepEqual(searchMeta.extraText, [
    'demo',
    'macpro',
    'zsh',
    '/w/logs',
    'slot-1',
    'Fix the login page',
    'node',
    'agent',
    'fix/login',
  ]);
});

test('the main pane is the most telling one, whatever order the panes are listed in', () => {
  const ladder: PaneOverrides[] = [
    { dead: true, active: true, status: { ...working, requiresAttention: true } },
    { lastChangedAt: AT },
    { lastChangedAt: AT + 1 },
    { active: true },
    { command: 'vim' },
    { status: { state: 'waiting' } },
    { command: 'node', status: { source: 'hook', requiresAttention: true } },
  ];
  const panes = ladder.map((overrides, index) => pane('demo', index, overrides));
  for (let count = panes.length; count > 0; count -= 1) {
    const some = panes.slice(0, count);
    for (const order of [some, [...some].reverse()])
      assert.equal(only(order).record.current?.tmuxTarget, `demo:0.${count - 1}`);
  }
  const equal = [pane('demo', 1), pane('demo', 0)];
  for (const order of [equal, [...equal].reverse()])
    assert.equal(only(order).record.current?.tmuxTarget, 'demo:0.0');
});

test('a session is closed only when every pane is dead', () => {
  const stateOf = (...panes: PaneOverrides[]) => {
    const { record, searchMeta } = only(panes.map((entry, index) => pane('demo', index, entry)));
    return [record.current?.state, searchMeta.stateBucket];
  };
  assert.deepEqual(stateOf({ dead: true }, { dead: true, status: working }), ['closed', 'closed']);
  assert.deepEqual(stateOf({ dead: true, status: working }, {}), ['idle', 'active']);
  assert.deepEqual(stateOf({}, { status: working }), ['active', 'active']);
  assert.deepEqual(stateOf({ status: { state: 'waiting' } }), ['idle', 'active']);
  assert.deepEqual(stateOf({ status: { state: 'stale' } }), ['unknown', 'active']);
});

test('titles keep the session name, drop noise and stay bounded', () => {
  const title = (text: string | undefined) =>
    only([pane('demo', 0, { title: text, cwd: '/w/repo' })]).record.title;
  for (const noise of [undefined, 'demo', 'macpro', 'zsh', 'repo'])
    assert.equal(title(noise), 'demo');
  assert.equal(title('x'.repeat(400)).length, WORKBENCH_TITLE_MAX_CHARS);
});

test('only positive evidence makes a session an idle shell', () => {
  const idle = (overrides: PaneOverrides) => only([pane('demo', 0, overrides)]).idleShell;
  assert.equal(idle({}), true);
  assert.equal(idle({ command: '-zsh' }), true);
  assert.equal(idle({ command: '/bin/ksh' }), true);
  for (const overrides of [
    { dead: true },
    { command: 'vim' },
    { command: undefined },
    { linkedRunner: 'claude' },
    { processRunnerIds: ['claude'] },
    { status: { source: 'hook' } },
    { status: { requiresAttention: true } },
    { status: { state: 'unknown' } },
  ] satisfies PaneOverrides[])
    assert.equal(idle(overrides), false, JSON.stringify(overrides));
  assert.equal(only([pane('demo', 0), pane('demo', 1, { command: 'vim' })]).idleShell, false);
});

const farm = () =>
  project([
    pane('demo-agent', 0),
    pane('demo-agent', 1, { command: 'node', status: working }),
    pane('promo-demo-1', 0, { cwd: '/w/storefront' }),
    pane('bare', 0),
    pane('demo-run', 0, { linkedRunId: 'run-1' }),
    pane('gone-demo', 0, { dead: true }),
  ]);

test('browsing All hides idle shells, and a bare state: is still browsing', () => {
  assert.deepEqual(names(farm(), {}), ['demo-agent', 'gone-demo']);
  assert.deepEqual(names(farm(), { query: 'state:active' }), ['demo-agent']);
});

test('searching All finds every match, idle shells included', () => {
  assert.deepEqual(names(farm(), { query: 'demo state:active' }), ['demo-agent', 'promo-demo-1']);
  assert.deepEqual(names(farm(), { query: 'storefront' }), ['promo-demo-1']);
  assert.deepEqual(names(farm(), { query: 'kind:terminal state:active' }), [
    'bare',
    'demo-agent',
    'promo-demo-1',
  ]);
  assert.deepEqual(names(farm(), { query: 'prompt:storefront' }), [], 'a folder is no prompt');
});

test('every facet count is the number of rows that facet returns', () => {
  for (const query of [undefined, 'state:active', 'demo', 'demo state:active', 'kind:terminal'])
    for (const kind of [undefined, 'run', 'native', 'terminal'] as const)
      for (const facet of WORKBENCH_FACETS) {
        const view = { ...(kind ? { kind } : {}), ...(query ? { query } : {}) };
        const { counts, rows } = list(farm(), { facet, ...view });
        assert.equal(counts[facet], rows.length, `${facet} for ${JSON.stringify(view)}`);
        if (facet === 'all') assert.equal(list(farm(), view).rows.length, rows.length);
      }
  assert.equal(list(farm(), { kind: 'terminal' }).counts.all, 4, 'idle shells were asked for');
  assert.deepEqual(names(farm(), { facet: 'tmux' }), [
    'bare',
    'demo-agent',
    'gone-demo',
    'promo-demo-1',
  ]);
});
