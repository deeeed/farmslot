import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';

import { DROP_REVIEW_READY, type DropReviewEvent } from '@farmslot/protocol';

import { DropReviewBridge } from './drop-review-bridge.js';
import { DropReviewFrame } from './drop-review-frame.js';

const grant = { nonce: 'n'.repeat(32), dropId: 'd1', sha256: 'a'.repeat(64) };
const ready = { type: DROP_REVIEW_READY, v: 1, ...grant };
const pick = {
  v: 1,
  kind: 'target',
  cause: 'pick',
  target: { tag: 'p', path: [1], viewport: { width: 390, height: 900 } },
};

/** Real channels stand in for the windows: a port is a message source like any frame. */
function setup(t: TestContext) {
  const { port1: frame, port2: sibling } = new MessageChannel();
  const events: DropReviewEvent[] = [];
  const broken: string[] = [];
  const clock = { now: 0 };
  const inner: MessagePort[] = [frame, sibling];
  const bridge = new DropReviewBridge(
    grant,
    {
      open: () => undefined,
      event: (event) => events.push(event),
      broken: (reason) => broken.push(reason),
    },
    () => clock.now,
  );
  const offer = (message: { data?: unknown; origin?: string; source?: MessagePort } = {}) => {
    const channel = new MessageChannel();
    inner.push(channel.port1, channel.port2);
    const accepted = bridge.accept(
      { data: ready, origin: 'null', source: frame, ports: [channel.port2], ...message },
      frame,
    );
    return { accepted, port: channel.port1 };
  };
  t.after(() => {
    bridge.close();
    for (const port of inner) port.close();
  });
  return { bridge, offer, events, broken, clock, frame, sibling };
}

/** Port messages arrive on later turns of the event loop. */
async function delivered() {
  for (let i = 0; i < 20; i++) await turn();
}

test('only this load, from this frame, with an opaque origin and one port, opens the bridge', (t) => {
  const { bridge, offer, frame, sibling } = setup(t);
  assert.equal(offer({ source: sibling }).accepted, false, 'a sibling frame that knows the nonce');
  assert.equal(offer({ origin: 'http://localhost:5174' }).accepted, false);
  assert.equal(offer({ data: { ...ready, nonce: 'm'.repeat(32) } }).accepted, false);
  assert.equal(offer({ data: { ...ready, dropId: 'd2' } }).accepted, false);
  assert.equal(offer({ data: { ...ready, sha256: 'b'.repeat(64) } }).accepted, false);
  assert.equal(offer({ data: { ...ready, extra: true } }).accepted, false);
  assert.equal(
    bridge.accept({ data: ready, origin: 'null', source: frame, ports: [] }, frame),
    false,
  );
  assert.equal(
    bridge.accept({ data: ready, origin: 'null', source: null, ports: [] }, undefined),
    false,
    'no frame on screen',
  );
  assert.equal(bridge.open, false);
  assert.equal(offer().accepted, true);
  assert.equal(bridge.open, true);
});

test('a replayed ready is refused and its port says nothing', async (t) => {
  const { offer, events } = setup(t);
  const first = offer();
  const replay = offer();
  assert.deepEqual([first.accepted, replay.accepted], [true, false]);
  replay.port.postMessage(pick);
  first.port.postMessage(pick);
  await delivered();
  assert.equal(events.length, 1);
});

test('anything but a target or a layout report closes the bridge', async (t) => {
  for (const forged of [
    { v: 1, kind: 'send', text: 'ship it' },
    { ...pick, commandId: 'x' },
    { ...pick, target: { ...pick.target, viewport: { width: Number.NaN, height: 1 } } },
    'hello',
  ]) {
    const { bridge, offer, events, broken } = setup(t);
    const { port } = offer();
    port.postMessage(forged);
    port.postMessage(pick);
    await delivered();
    assert.deepEqual([events, broken, bridge.open], [[], ['protocol'], false]);
  }
});

test('a flood closes the bridge; the same messages over time do not', async (t) => {
  const slow = setup(t);
  const calm = slow.offer().port;
  for (let burst = 0; burst < 3; burst++) {
    slow.clock.now += 6000;
    for (let i = 0; i < 40; i++) calm.postMessage(pick);
    await delivered();
  }
  assert.deepEqual([slow.events.length, slow.broken], [120, []]);

  const { offer, events, broken } = setup(t);
  const { port } = offer();
  for (let i = 0; i < 200; i++) port.postMessage(pick);
  await delivered();
  assert.deepEqual([events.length, broken], [80, ['flood']]);
});

test('another page in the frame, or teardown, makes its port stale', async (t) => {
  const { bridge, offer, events, broken } = setup(t);
  const { port } = offer();
  bridge.loaded();
  assert.equal(bridge.open, true, 'the review itself finished loading');
  bridge.loaded();
  assert.deepEqual([bridge.open, broken], [false, ['navigated']]);
  port.postMessage(pick);
  await delivered();
  assert.deepEqual(events, []);
  assert.equal(offer().accepted, false, 'a closed load never reopens');

  const torn = setup(t);
  const late = torn.offer().port;
  torn.bridge.close();
  late.postMessage(pick);
  await delivered();
  assert.deepEqual([torn.events, torn.broken], [[], []]);
});

test('the host sends mode and reveal commands only, with no draft or credential in them', async (t) => {
  const { bridge, offer } = setup(t);
  const { port } = offer();
  const heard: unknown[] = [];
  port.onmessage = ({ data }) => heard.push(data);
  const target = { tag: 'p', path: [1], viewport: { width: 390, height: 900 } };
  bridge.mode('inspect');
  bridge.reveal(4, target);
  await delivered();
  assert.deepEqual(heard, [
    { v: 1, kind: 'mode', mode: 'inspect' },
    { v: 1, kind: 'reveal', ref: 4, target },
  ]);
});

test('a frame says why it closed, and says so soon when an error page loaded instead', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const opened = async () => {
    const on = { changed: () => undefined, open: () => undefined, event: () => undefined };
    const loadGrant = async () => ({ ...grant, reviewUrl: '/r', parentOrigin: 'http://localhost' });
    const frame = new DropReviewFrame({ id: 'd1', sha256: grant.sha256 }, on, loadGrant);
    await turn();
    return frame;
  };
  const refused = await opened();
  refused.loaded();
  t.mock.timers.tick(2000);
  assert.match(refused.error, /did not load/);

  const navigated = await opened();
  navigated.loaded();
  navigated.loaded();
  t.mock.timers.tick(30_000);
  assert.match(navigated.error, /left the drop/);
});
