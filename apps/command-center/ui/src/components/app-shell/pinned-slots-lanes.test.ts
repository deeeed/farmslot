import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { PartType } from 'lit/directive.js';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';
import { cssDeclarations } from '../../testing/css-rules.js';
import { litBindings, litButtonClick, litText } from '../../testing/lit-text.js';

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

const {
  LaneArchiveWake,
  LaneElapsed,
  laneElapsedText,
  pinnedArchivedCount,
  pinnedChildLanes,
  renderPinnedChildLanes,
  splitClosedLanes,
} = await import('./pinned-slots-lanes.js');
const { indexNativeSessions } = await import('../app-shell-nav-model.js');

const { renderAppShellStyles } = await import('../app-shell-styles.js');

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

test('open and closed lanes with a bare numbered label also show the session name', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const named = (id: string, state: NativeSessionInfo['state'], laneLabel: string, name: string) =>
    lane(id, state, {
      name,
      hierarchy: { parentSessionId: 'lead', parentExecutionNodeId: 'node-a', laneLabel },
    });
  const titles = (name: string) => {
    const sessions = indexNativeSessions([
      session('lead', 'running'),
      named('open', 'idle', 'Lane 248', name),
      named('shut', 'closed', 'Lane 216', 'sidebar-icons-216'),
      named('told', 'idle', 'Lane 244: Reply to message', 'fix-chat-reply-244'),
    ]);
    const lanes = pinnedChildLanes(sessions, 'node-a', 'lead');
    return () => renderPinnedChildLanes('named-pin', lanes, () => undefined);
  };
  const render = titles('fix-ios-window-248');
  const toggle: ((event: Event) => unknown) | undefined = litButtonClick(
    render(),
    'pinned-child-lanes-toggle',
  );
  toggle?.(new Event('click'));
  assert.match(litText(render()), />\s*Lane 248: fix-ios-window-248\s*</);
  const rows = laneRows(render());
  assert.equal(rows.open?.title, 'Lane 248: fix-ios-window-248\nidle');
  assert.equal(rows.shut?.title, 'Lane 216: sidebar-icons-216\nclosed');
  assert.equal(rows.told?.title, 'Lane 244: Reply to message\nidle');
  assert.equal(laneRows(titles('renamed')()).open?.title, 'Lane 248: renamed\nidle');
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

test('lane rows and toggles take hover and focus feedback from the shell stylesheet', () => {
  const css = litText(renderAppShellStyles(true, 240));
  const rule = (selector: string) => cssDeclarations(css, `farm-app ${selector}`);
  for (const name of ['.fa-pinned-lane', '.fa-pinned-lanes-toggle', '.fa-pinned-lanes-more']) {
    assert.equal(rule(name).color, colors.textSecondary, name);
    assert.equal(rule(name).cursor, 'pointer', name);
    assert.equal(rule(`${name}:hover`).background, colors.bgCardHover, name);
    assert.equal(rule(`${name}:hover`).color, colors.textPrimary, name);
    assert.equal(rule(`${name}:focus-visible`).outline, `1.5px solid ${colors.accent}`, name);
  }
  for (const name of ['.fa-pinned-lane', '.fa-pinned-lanes-toggle']) {
    assert.equal(rule(`${name}[data-lane-attention]:hover`).color, colors.statusWarn, name);
  }
});

test('lane rows and toggles set no inline style that would beat :hover', () => {
  const sessions = indexNativeSessions([
    session('lead', 'running'),
    lane('asks', 'waiting', { pendingRequestSince: iso(-5 * MIN) }),
    lane('busy', 'running'),
    lane('done', 'closed', { closedAt: iso(-25 * 60 * MIN) }),
  ]);
  const lanes = pinnedChildLanes(sessions, 'node-a', 'lead');
  const render = () => renderPinnedChildLanes('hover-pin', lanes, () => undefined);
  const click = (testId: string) => {
    const handler: ((event: Event) => unknown) | undefined = litButtonClick(render(), testId);
    assert.ok(handler, testId);
    handler(new Event('click'));
  };
  click('pinned-child-lanes-toggle');
  click('pinned-archived-lanes-toggle');
  const tags = [
    ...litText(render()).matchAll(/<(?:a|button)\b[\s\S]*?class="([\w-]+)"[\s\S]*?\n?\s*>/g),
  ];
  assert.deepEqual(tags.map(([, name]) => name).sort(), [
    'fa-pinned-lane',
    'fa-pinned-lane',
    'fa-pinned-lane',
    'fa-pinned-lanes-more',
    'fa-pinned-lanes-toggle',
  ]);
  for (const [tag, name] of tags) assert.doesNotMatch(tag, /\sstyle=/, name);
  // The toggle, then the attention lane, then the two that need nothing.
  assert.deepEqual(litBindings(render(), '?data-lane-attention='), [true, true, false, false]);
});

test('closed lanes fold into a "+N archived" row only once closed more than 24 hours', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const day = 24 * 60 * MIN;
  const sessions = indexNativeSessions([
    session('lead', 'running'),
    lane('busy', 'running', { startedAt: iso(-9 * day) }),
    lane('edge', 'closed', { closedAt: iso(-day), startedAt: iso(-9 * day) }),
    lane('old', 'closed', { closedAt: iso(-day - 1), startedAt: iso(-9 * day) }),
    // Closed by a host that records no close time: judged by its start.
    lane('legacy', 'closed', { startedAt: iso(-2 * day) }),
    lane('unknown', 'closed'),
    lane('broken', 'failed', { startedAt: iso(-9 * day) }),
    // A closed lane's own running lane is listed beside it, not folded away with it.
    session('nested', 'running', {
      hierarchy: { parentSessionId: 'old', parentExecutionNodeId: 'node-a' },
    }),
  ]);
  const lanes = pinnedChildLanes(sessions, 'node-a', 'lead');
  const ids = (rows: readonly { session: NativeSessionInfo }[]) =>
    rows.map((row) => row.session.id).sort();
  const split = splitClosedLanes(
    lanes.filter((row) => row.rollup.status === 'closed'),
    NOW,
  );
  assert.deepEqual(ids(split.archived), ['legacy', 'old']);
  assert.deepEqual(ids(split.recent), ['edge', 'unknown']);

  const render = () => renderPinnedChildLanes('fold-pin', lanes, () => undefined);
  const shown = () => Object.keys(laneRows(render())).sort();
  const click = (testId: string) => {
    const handler: ((event: Event) => unknown) | undefined = litButtonClick(render(), testId);
    handler?.(new Event('click'));
  };
  click('pinned-child-lanes-toggle');
  const live = ['broken', 'busy', 'edge', 'nested', 'unknown'];
  assert.deepEqual(shown(), live);
  assert.match(litText(render()), /\+2 archived/);
  click('pinned-archived-lanes-toggle');
  assert.deepEqual(shown(), [...live, 'legacy', 'old'].sort());
  assert.match(litText(render()), /Hide archived/);
  click('pinned-archived-lanes-toggle');
  assert.deepEqual(shown(), live);

  // Time alone folds the next lane, which the memoized card learns from the count.
  assert.equal(pinnedArchivedCount('fold-pin', lanes), 2);
  t.mock.timers.setTime(NOW + 1);
  assert.equal(pinnedArchivedCount('fold-pin', lanes), 3);
  assert.equal(pinnedArchivedCount('never-opened', lanes), 0);
});

test('an unfolded pin redraws itself once when its next lane turns 24 hours old', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
  const day = 24 * 60 * MIN;
  const sessions = indexNativeSessions([
    session('lead', 'running'),
    lane('later', 'closed', { closedAt: iso(-60 * MIN) }),
    lane('next', 'closed', { closedAt: iso(MIN - day) }),
    lane('unknown', 'closed'),
  ]);
  const lanes = pinnedChildLanes(sessions, 'node-a', 'lead');
  let redraws = 0;
  const mount = () => {
    const wake = new LaneArchiveWake({ type: PartType.CHILD });
    Object.assign(wake, { isConnected: true });
    wake.render(lanes, () => (redraws += 1));
    return wake;
  };
  mount();
  t.mock.timers.tick(MIN);
  assert.equal(redraws, 0);
  t.mock.timers.tick(1);
  assert.equal(redraws, 1);
  t.mock.timers.setTime(NOW);
  const gone = mount();
  Reflect.get(gone, 'disconnected').call(gone);
  t.mock.timers.tick(day);
  assert.equal(redraws, 1);
});
