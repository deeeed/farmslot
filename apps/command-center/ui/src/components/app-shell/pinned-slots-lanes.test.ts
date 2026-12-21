import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { PartType } from 'lit/directive.js';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { litBindings, litText } from '../../testing/lit-text.js';

// A gateway whose connection the test drives: no socket or shared client state.
type ConnectionState = 'connected' | 'disconnected';
const listeners = new Set<(state: ConnectionState) => void>();
const gateway = {
  connectionState: 'connected' as ConnectionState,
  onConnectionChange(callback: (state: ConnectionState) => void) {
    listeners.add(callback);
    return () => listeners.delete(callback);
  },
};
const setConnection = (state: ConnectionState) => {
  gateway.connectionState = state;
  for (const listener of [...listeners]) listener(state);
};
mock.module('../../gateway-client.js', { namedExports: { gateway } });

const { LaneElapsed, laneElapsedText, pinnedChildLanes, renderPinnedChildLanes } =
  await import('./pinned-slots-lanes.js');
const { indexNativeSessions } = await import('../app-shell-nav-model.js');

const MIN = 60_000;
const NOW = Date.parse('2026-12-02T00:00:00.000Z');
const iso = (offset: number) => new Date(NOW + offset).toISOString();

function session(
  id: string,
  state: NativeSessionInfo['state'],
  extra: Partial<NativeSessionInfo> = {},
): NativeSessionInfo {
  return {
    id,
    generation: 'gen-1',
    hostPid: 100,
    runner: 'claude',
    nativeSessionId: `ns-${id}`,
    ownerPrincipalId: 'owner-1',
    executionNodeId: 'node-a',
    accountContextId: 'native-local:owner-1',
    cwd: '/tmp/workspace',
    executable: 'claude',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    state,
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
    ...extra,
  };
}

const lane = (id: string, state: NativeSessionInfo['state'], extra?: Partial<NativeSessionInfo>) =>
  session(id, state, {
    hierarchy: { parentSessionId: 'lead', parentExecutionNodeId: 'node-a', laneLabel: id },
    ...extra,
  });

/** The elapsed label's arguments when a state cell is the live directive, else undefined. */
function elapsedArgs(cell: unknown): { state: string; startMs: number } | undefined {
  if (typeof cell !== 'object' || cell === null || !('_$litDirective$' in cell)) return undefined;
  assert.equal(cell._$litDirective$, LaneElapsed);
  assert.ok('values' in cell && Array.isArray(cell.values));
  const [state, startMs] = cell.values;
  assert.equal(typeof state, 'string');
  assert.equal(typeof startMs, 'number');
  return { state: String(state), startMs: Number(startMs) };
}

/** Each lane row's first paint and tooltip, by lane id; `live` marks a self-updating label. */
function laneRows(rendered: unknown) {
  const rows = [
    ...litText(rendered).matchAll(
      /data-pinned-lane=node-a\/([\w-]+)[\s\S]*?title=([\s\S]*?)\n\s*><span/g,
    ),
  ];
  const cells = litBindings(rendered, /style="flex:none"\s*>$/);
  assert.equal(cells.length, rows.length);
  return Object.fromEntries(
    rows.map(([, id, title], index) => {
      const args = elapsedArgs(cells[index]);
      const shown = args ? laneElapsedText(args.state, args.startMs) : String(cells[index]);
      return [id, { shown, title, live: Boolean(args) }];
    }),
  );
}

test('active child lanes show compact elapsed time; every lane row explains itself on hover', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const sessions = indexNativeSessions([
    session('lead', 'running'),
    lane('turn', 'running', { turnStartedAt: iso(-26 * MIN), startedAt: iso(-180 * MIN) }),
    lane('session', 'running', { startedAt: iso(-65 * MIN) }),
    lane('fresh', 'starting', { turnStartedAt: iso(-20_000) }),
    lane('invalid', 'running', { turnStartedAt: 'not-a-date' }),
    lane('future', 'running', { turnStartedAt: iso(5 * MIN) }),
    lane('missing', 'running'),
    lane('quiet', 'idle', { startedAt: iso(-10 * MIN) }),
    lane('broken', 'failed', {
      startedAt: iso(-10 * MIN),
      error: 'Native runner exited: code=143',
    }),
  ]);
  const lanes = pinnedChildLanes(sessions, 'node-a', 'lead');
  const render = () => renderPinnedChildLanes('lead-rows', lanes, () => undefined);
  const toggle = litBindings(render(), /@click/)[0];
  (toggle as (event: Event) => void)({ preventDefault() {}, stopPropagation() {} } as Event);
  const rows = laneRows(render());

  assert.deepEqual(rows.turn, {
    shown: 'running · 26m',
    title: `turn\nrunning\nTurn started ${new Date(NOW - 26 * MIN).toLocaleString()}`,
    live: true,
  });
  assert.equal(rows.session.shown, 'running · 1h 05m');
  assert.match(rows.session.title, /^session\nrunning\nSession started /);
  assert.equal(rows.fresh.shown, 'starting · <1m');
  for (const id of ['invalid', 'future', 'missing']) {
    assert.deepEqual(rows[id], { shown: 'running', title: `${id}\nrunning`, live: false }, id);
  }
  assert.deepEqual(rows.quiet, { shown: 'idle', title: 'quiet\nidle', live: false });
  assert.deepEqual(rows.broken, {
    shown: 'failed',
    title: 'broken\nfailed: Native runner exited: code=143',
    live: false,
  });
});

/** An elapsed label outside a DOM: records repaints, and mounts or unmounts like Lit does. */
class Label extends LaneElapsed {
  painted: unknown[] = [];
  constructor() {
    super({ type: PartType.CHILD });
    // Lit marks a label connected when it attaches it to a mounted part, before the first render.
    this.isConnected = true;
  }
  override setValue(value: unknown): void {
    this.painted.push(value);
  }
  unmount(): void {
    this.isConnected = false;
    this.disconnected();
  }
  remount(): void {
    this.isConnected = true;
    this.reconnected();
  }
}

test('elapsed labels share a 30s clock that stops when they unmount or the gateway disconnects', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: NOW });
  const a = new Label();
  const b = new Label();
  const paints = () => [a.painted.length, b.painted.length];

  assert.equal(a.render('running', NOW - 26 * MIN), 'running · 26m');
  b.render('starting', NOW - 20_000);
  assert.equal(listeners.size, 1);
  t.mock.timers.tick(29_999);
  assert.deepEqual(paints(), [0, 0]);
  t.mock.timers.tick(1);
  assert.deepEqual(a.painted, ['running · 26m']);
  t.mock.timers.tick(30_000);
  assert.deepEqual(a.painted, ['running · 26m', 'running · 27m']);
  assert.deepEqual(b.painted, ['starting · <1m', 'starting · 1m']);

  // A re-render of the same label does not join the clock twice.
  a.render('running', NOW - 26 * MIN);
  t.mock.timers.tick(30_000);
  assert.deepEqual(paints(), [3, 3]);

  // A disconnected gateway stops the clock; reconnecting repaints at once and resumes it.
  setConnection('disconnected');
  t.mock.timers.tick(90_000);
  assert.deepEqual(paints(), [3, 3]);
  setConnection('connected');
  assert.deepEqual(paints(), [4, 4]);
  t.mock.timers.tick(30_000);
  assert.deepEqual(paints(), [5, 5]);

  // One unmounted label stops repainting; the last one stops the clock and its connection watch.
  b.unmount();
  t.mock.timers.tick(30_000);
  assert.deepEqual(paints(), [6, 5]);
  a.unmount();
  assert.equal(listeners.size, 0);
  t.mock.timers.tick(90_000);
  assert.deepEqual(paints(), [6, 5]);

  // Remounting (the shell re-attached) repaints at once and restarts the clock.
  a.remount();
  assert.deepEqual(paints(), [7, 5]);
  t.mock.timers.tick(30_000);
  assert.deepEqual(paints(), [8, 5]);
  a.unmount();
  assert.equal(listeners.size, 0);
});
