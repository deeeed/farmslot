import assert from 'node:assert/strict';
import test from 'node:test';

import {
  filterFleetHealthNodes,
  FLEET_HEALTH_FILTER_FIELD,
  type FleetHealthConnection,
  FleetHealthFeed,
  type FleetHealthGetResult,
  fleetHealthPillLabel,
  type FleetHealthSeverity,
  type FleetHealthSnapshot,
  type FleetNodeFacts,
  fleetNodeFacts,
  type FleetNodeHealth,
  type FleetNodeLoad,
  formatFleetUptime,
  nodeDeployCommand,
  nodeHealthReasons,
  nodeHealthSeverity,
  summarizeFleetHealth,
} from '../src/index.js';

const load: FleetNodeLoad = {
  cpuPercent: 10,
  memoryPercent: 20,
  diskPercent: 30,
  headroom: 'green',
  diskLevel: 'ok',
  collectedAt: '2026-01-01T00:00:00.000Z',
};
const facts = (change: Partial<FleetNodeFacts> = {}): FleetNodeFacts => ({
  machine: 'a',
  online: true,
  connected: true,
  draining: false,
  build: { behind: false, freshness: 'current' },
  load,
  captureHelper: { status: 'ok', version: '1' },
  cli: [],
  parity: [],
  parityCheckedAt: '2026-01-01T00:00:00.000Z',
  ...change,
});
const node = (machine: string, severity: FleetHealthSeverity): FleetNodeHealth => ({
  ...facts({ machine }),
  severity,
  reasons: [],
});
const snapshot = (
  nodes: FleetNodeHealth[],
  change: Partial<FleetHealthSnapshot> = {},
): FleetHealthSnapshot => ({
  epoch: 'one',
  revision: 1,
  generatedAt: '2026-01-01T00:00:00.000Z',
  checkedAt: { fast: '2026-01-01T00:00:00.000Z', parity: null },
  errors: [],
  gateway: {
    severity: 'healthy',
    version: '1',
    protocolVersion: '1',
    uptimeSec: 1,
    drain: { draining: false },
    connectedNodes: nodes.filter(({ severity }) => severity !== 'offline').length,
    totalNodes: nodes.length,
    checks: [],
  },
  nodes,
  incidents: [],
  ...change,
});

test('a node is as healthy as its worst fact', () => {
  const check = { id: 'x', label: 'X', detail: 'broken' };
  const cases: [FleetHealthSeverity, Partial<FleetNodeFacts>][] = [
    ['healthy', {}],
    ['healthy', { load: undefined, captureHelper: { status: 'unknown' } }],
    ['offline', { online: false, connected: false }],
    ['warning', { connected: false }],
    ['warning', { draining: true }],
    ['warning', { build: { behind: true, freshness: 'behind' } }],
    ['degraded', { build: { behind: true, freshness: 'incompatible' } }],
    ['warning', { load: { ...load, headroom: 'yellow' } }],
    ['degraded', { load: { ...load, headroom: 'red' } }],
    ['degraded', { load: { ...load, diskLevel: 'critical' } }],
    ['warning', { load: { ...load, tcpSeverity: 'warning' } }],
    ['degraded', { captureHelper: { status: 'fail' } }],
    ['warning', { captureHelper: { status: 'warn' } }],
    ['degraded', { cli: [{ ...check, status: 'fail' }] }],
    ['warning', { parity: [{ ...check, status: 'fail' }] }],
    ['degraded', { parityError: 'timed out' }],
  ];
  for (const [expected, change] of cases)
    assert.equal(nodeHealthSeverity(facts(change)), expected, JSON.stringify(change));
});

test('reasons are worst first, and an offline node has only that one', () => {
  const broken = { draining: true, load: { ...load, headroom: 'red' as const } };
  assert.deepEqual(
    nodeHealthReasons(facts(broken)).map(({ severity }) => severity),
    ['degraded', 'warning'],
  );
  assert.deepEqual(nodeHealthReasons(facts({ ...broken, online: false, connected: false })), [
    { severity: 'offline', text: 'Node is offline' },
  ]);
});

test('an offline node degrades the fleet, and the pill counts connected nodes', () => {
  const summary = summarizeFleetHealth(snapshot([node('a', 'healthy'), node('b', 'offline')]));
  assert.equal(summary.severity, 'degraded');
  assert.deepEqual(summary.nodes, { healthy: 1, warning: 0, degraded: 0, offline: 1 });
  assert.equal(fleetHealthPillLabel(summary), 'Gateway + 1/2 Nodes');
  const unchecked = snapshot([], { checkedAt: { fast: null, parity: null } });
  assert.equal(summarizeFleetHealth(unchecked).checked, false);
  const failing = snapshot([node('a', 'healthy')]);
  failing.gateway.severity = 'degraded';
  assert.equal(summarizeFleetHealth(failing).severity, 'degraded');
});

test('filters keep their severities, worst first then by name', () => {
  const nodes = [
    node('c', 'healthy'),
    node('b', 'warning'),
    node('z', 'offline'),
    node('d', 'degraded'),
    node('a', 'healthy'),
  ];
  const names = (filter: Parameters<typeof filterFleetHealthNodes>[1]) =>
    filterFleetHealthNodes(nodes, filter)
      .map(({ machine }) => machine)
      .join('');
  assert.equal(names('all'), 'zdbac');
  assert.equal(names('degraded'), 'zd');
  assert.equal(names('warnings'), 'b');
  assert.equal(names('healthy'), 'ac');
  assert.equal(FLEET_HEALTH_FILTER_FIELD.read(new URLSearchParams('healthFilter=nope')), 'all');
});

test('the update command targets the farm home the node runs from', () => {
  assert.equal(nodeDeployCommand('a'), 'bash scripts/deploy-node.sh a');
  assert.equal(nodeDeployCommand('a', '/Users/x/.farmslot'), 'bash scripts/deploy-node.sh a');
  assert.match(nodeDeployCommand('a', '/Users/x/.farmslot-dev'), / a --instance dev$/);
  assert.match(nodeDeployCommand('a', "/srv/it's"), / a --home '\/srv\/it'\\''s'$/);
});

test('a node card never shows a check that has not run as passed', () => {
  const status = (change: Partial<FleetNodeFacts>, id: string) =>
    fleetNodeFacts(facts(change)).find((fact) => fact.id === id)?.status;
  assert.equal(status({}, 'parity'), 'ok');
  assert.equal(status({ parityCheckedAt: undefined }, 'parity'), 'unknown');
  assert.equal(status({ parityError: 'x' }, 'parity'), 'fail');
  assert.equal(status({ load: undefined }, 'load'), 'unknown');
  assert.equal(status({ build: { behind: false } }, 'build'), 'unknown');
  assert.equal(status({ build: { behind: true, freshness: 'behind' } }, 'build'), 'warn');
  assert.equal(formatFleetUptime(59), '<1m');
  assert.equal(formatFleetUptime(7_500), '2h 5m');
  assert.equal(formatFleetUptime(277_200), '3d 5h');
});

function connection() {
  const requests: {
    method: 'get' | 'refresh';
    resolve(value: FleetHealthGetResult): void;
    reject(error: Error): void;
  }[] = [];
  const ask = (method: 'get' | 'refresh') =>
    new Promise<FleetHealthGetResult>((resolve, reject) =>
      requests.push({ method, resolve, reject }),
    );
  const connectionListeners = new Set<() => void>();
  const events = new Set<(payload: { snapshot: FleetHealthSnapshot }) => void>();
  const fake = {
    connected: true,
    identity: 'admin',
    requests,
    events,
    connectionListeners,
    change(connected: boolean) {
      fake.connected = connected;
      for (const listener of connectionListeners) listener();
    },
  };
  const client: FleetHealthConnection = {
    get: () => ask('get'),
    refresh: () => ask('refresh'),
    onUpdated: (_event, listener) => {
      events.add(listener);
      return () => events.delete(listener);
    },
    isConnected: () => fake.connected,
    identity: () => fake.identity,
    onConnectionChange: (listener) => {
      connectionListeners.add(listener);
      return () => connectionListeners.delete(listener);
    },
  };
  return { fake, feed: new FleetHealthFeed(client) };
}
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const revision = (value: number, epoch = 'one') => ({
  snapshot: snapshot([], { revision: value, epoch }),
});

test('the feed keeps the newest snapshot and reads again after a reconnect', async () => {
  const { fake, feed } = connection();
  const stop = feed.subscribe(() => {});
  const stopOther = feed.subscribe(() => {});
  assert.equal(fake.requests.length, 1, 'two views share one read');
  for (const listener of fake.events) listener(revision(5));
  fake.requests[0].resolve(revision(4));
  await turn();
  assert.equal(feed.state().snapshot?.revision, 5, 'a late reply does not replace a newer event');

  fake.change(false);
  assert.equal(feed.state().connected, false);
  assert.equal(feed.state().snapshot?.revision, 5);
  fake.change(true);
  fake.requests[1].resolve(revision(1, 'two'));
  await turn();
  assert.equal(feed.state().snapshot?.epoch, 'two', 'a restarted gateway counts from the start');

  stop();
  assert.equal(fake.events.size, 1);
  stopOther();
  assert.equal(fake.events.size + fake.connectionListeners.size, 0);
});

test('the feed drops an answer from an earlier connection and a refused read clears it', async () => {
  const { fake, feed } = connection();
  feed.subscribe(() => {});
  fake.change(true);
  fake.requests[0].resolve(revision(9, 'old'));
  await turn();
  assert.equal(feed.state().snapshot, undefined);
  fake.requests[1].resolve(revision(1));
  await turn();
  fake.change(true);
  fake.requests[2].reject(new Error('admin only'));
  await turn();
  assert.equal(feed.state().snapshot, undefined);
  assert.equal(feed.state().error, 'admin only');
});

test('another gateway or account never sees the held snapshot', async () => {
  const { fake, feed } = connection();
  feed.subscribe(() => {});
  fake.requests[0].resolve(revision(1));
  await turn();
  fake.change(true);
  assert.equal(feed.state().snapshot?.revision, 1, 'the same account keeps it over a reconnect');
  fake.identity = 'operator';
  fake.change(true);
  assert.equal(feed.state().snapshot, undefined);
});

test('a refresh runs once at a time and its failure keeps the snapshot', async () => {
  const { fake, feed } = connection();
  feed.subscribe(() => {});
  fake.requests[0].resolve(revision(1));
  await turn();
  const running = feed.refresh();
  void feed.refresh();
  assert.equal(fake.requests.length, 2);
  assert.equal(feed.state().refreshing, true);
  fake.requests[1].reject(new Error('timed out'));
  await running;
  assert.deepEqual(
    [feed.state().refreshing, feed.state().error, feed.state().snapshot?.revision],
    [false, 'timed out', 1],
  );
});

test('an open health view re-reads the cached times until it closes', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { fake, feed } = connection();
  const stop = feed.follow(() => {});
  t.mock.timers.tick(60_000);
  assert.equal(fake.requests.length, 2);
  assert.equal(fake.requests[1].method, 'get');
  fake.requests[1].reject(new Error('timed out'));
  await turn();
  assert.equal(feed.state().error, 'timed out');
  t.mock.timers.tick(60_000);
  fake.requests[2].resolve(revision(1));
  await turn();
  assert.equal(feed.state().error, '', 'a later read clears it');
  stop();
  t.mock.timers.tick(180_000);
  assert.equal(fake.requests.length, 3);
});
