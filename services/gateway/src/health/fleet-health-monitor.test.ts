import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import {
  FLEET_HEALTH_INCIDENT_LIMIT,
  type FleetHealthSnapshot,
  type GatewayDoctorCheck,
  type MachineHealth,
  type NodeInfo,
} from '@farmslot/protocol';

import type { NodeParityReport } from '../methods/gateway-doctor-parity.js';

import {
  FLEET_HEALTH_TIMING,
  FleetHealthMonitor,
  type FleetHealthMonitorDeps,
  type MonitoredSection,
} from './fleet-health-monitor.js';

const NOW = Date.parse('2026-01-01T00:00:00.000Z');
const { firstFastMs, fastMs, firstParityMs, parityMs, fastTimeoutMs, parityTimeoutMs } =
  FLEET_HEALTH_TIMING;

const node = (machine: string, change: Partial<NodeInfo> = {}): NodeInfo => ({
  machine,
  pid: 1,
  connectedAt: '2025-12-31T00:00:00.000Z',
  uptime: 60,
  buildSha: 'a'.repeat(40),
  freshness: 'current',
  ...change,
});

const health = (machine: string, cpuPercent = 10): MachineHealth => ({
  machine,
  online: true,
  headroom: 'green',
  system: {
    cpuPercent,
    memoryPercent: 30,
    memoryUsedGb: 3,
    memoryTotalGb: 10,
    diskPercent: 40,
    loadAvg1: 1,
    loadAvg5: 1,
    collectedAt: '2025-12-31T12:00:00.000Z',
  },
});

const report = (
  machine: string,
  change: Partial<NonNullable<NodeParityReport['facts']>> = {},
): NodeParityReport => ({
  machine,
  host: `${machine}.local`,
  deploy: { instance: 'prod' },
  facts: {
    runtimes: {},
    litellmKey: 'aaaa',
    modelsJson: 'bbbb',
    tokens: {},
    skills: { sha: 'd'.repeat(40), dirty: false },
    captureHelper: '0.4.2',
    claudeLoggedIn: true,
    ...change,
  },
});

/** Runs promise callbacks between two moves of the mocked clock. */
const settle = async () => {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
};

function setup(t: TestContext, overrides: Partial<FleetHealthMonitorDeps> = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: NOW });
  const fleet = {
    nodes: [node('a'), node('b')],
    machines: [health('a'), health('b')],
    reports: [report('a'), report('b')],
    checks: new Map<MonitoredSection, GatewayDoctorCheck[]>(),
    stopping: false,
  };
  const published: FleetHealthSnapshot[] = [];
  const calls = { fleet: 0, sections: [] as string[], parity: [] as (string | undefined)[] };
  const monitor = new FleetHealthMonitor({
    build: { protocolVersion: '1' },
    version: async () => '1.0.0',
    uptimeSec: () => 5,
    drain: () => ({ draining: false }),
    isDraining: () => false,
    nodes: () => fleet.nodes,
    fleet: async () => {
      calls.fleet += 1;
      return { configured: ['a', 'b'], machines: fleet.machines };
    },
    section: async (id) => {
      calls.sections.push(id);
      return { id, label: id, checks: fleet.checks.get(id) ?? [] };
    },
    probeParity: async (machines) => {
      calls.parity.push(machines?.join());
      return fleet.reports.filter((entry) => !machines || machines.includes(entry.machine));
    },
    publish: (snapshot) => published.push(snapshot),
    isStopping: () => fleet.stopping,
    ...overrides,
  });
  t.after(() => monitor.dispose());
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms);
    await settle();
  };
  return { monitor, fleet, published, calls, advance };
}

const severities = ({ nodes }: FleetHealthSnapshot) =>
  Object.fromEntries(nodes.map(({ machine, severity }) => [machine, severity]));
const kinds = (monitor: FleetHealthMonitor) =>
  monitor.snapshot().incidents.map(({ kind, machine }) => `${kind}:${machine ?? 'gateway'}`);

test('each tier runs on its own cadence and reads nothing before its time', async (t) => {
  const { monitor, calls, advance } = setup(t);
  monitor.start();
  assert.deepEqual(monitor.snapshot().checkedAt, { fast: null, parity: null });
  await advance(firstFastMs);
  assert.equal(calls.fleet, 1);
  assert.deepEqual(calls.sections, ['gateway']);
  assert.equal(calls.parity.length, 0);

  await advance(firstParityMs - firstFastMs);
  assert.deepEqual(calls.parity, [undefined]);
  assert.deepEqual(calls.sections, ['gateway', 'workspace']);

  await advance(fastMs - (firstParityMs - firstFastMs) - 1);
  assert.equal(calls.fleet, 1, 'one millisecond before the next fast run');
  await advance(1);
  assert.equal(calls.fleet, 2);
  for (let elapsed = firstFastMs + fastMs; elapsed < firstParityMs + parityMs - fastMs; )
    await advance(fastMs).then(() => (elapsed += fastMs));
  assert.equal(calls.parity.length, 1, 'parity waits for its own five minutes');
  await advance(fastMs);
  assert.equal(calls.parity.length, 2);
});

test('a run in progress is joined, never overlapped, and a connection queues one more', async (t) => {
  let running = 0;
  let most = 0;
  let runs = 0;
  let release = () => {};
  const { monitor, advance } = setup(t, {
    fleet: async () => {
      runs += 1;
      running += 1;
      most = Math.max(most, running);
      await new Promise<void>((resolve) => (release = resolve));
      running -= 1;
      return { configured: ['a'], machines: [] };
    },
  });
  monitor.start();
  await advance(firstFastMs);
  const joined = [monitor.refresh(), monitor.refresh()];
  await settle();
  assert.equal(runs, 1, 'both refreshes join the running check');
  monitor.nodeConnected('a');
  monitor.nodeConnected('b');
  await settle();
  assert.equal(runs, 1);
  release();
  await Promise.all(joined);
  await settle();
  assert.equal(runs, 2, 'both connections share one later run');
  release();
  await settle();
  assert.equal(runs, 2);
  assert.equal(most, 1);
});

test('a hung check is reported and not started again; the other results still arrive', async (t) => {
  const { monitor, calls, advance } = setup(t, {
    section: () => new Promise(() => {}),
  });
  monitor.start();
  await advance(firstFastMs);
  assert.equal(monitor.snapshot().checkedAt.fast, null);
  await advance(fastTimeoutMs);
  assert.ok(monitor.snapshot().checkedAt.fast);
  assert.deepEqual(monitor.snapshot().errors, ['gateway: no answer within 15s']);
  assert.equal(monitor.snapshot().gateway.severity, 'warning', 'unchecked is not healthy');
  assert.equal(calls.fleet, 1);
  await advance(fastMs);
  assert.equal(calls.fleet, 2);
  assert.ok(monitor.snapshot().errors.includes('gateway: the previous check is still running'));
});

test('a failed check keeps what it last reported', async (t) => {
  let fail = false;
  const { monitor, advance } = setup(t, {
    probeParity: async () => {
      if (fail) throw new Error('ssh is down');
      return [report('a'), report('b', { captureHelper: null })];
    },
  });
  monitor.start();
  await advance(firstParityMs);
  assert.deepEqual(severities(monitor.snapshot()), { a: 'healthy', b: 'warning' });
  fail = true;
  await advance(parityMs);
  assert.deepEqual(monitor.snapshot().errors, ['node-parity: ssh is down']);
  assert.deepEqual(severities(monitor.snapshot()), { a: 'healthy', b: 'warning' });
});

test('only a meaningful change is published', async (t) => {
  const { monitor, fleet, published, advance } = setup(t);
  monitor.start();
  await advance(firstFastMs);
  assert.equal(published.length, 1);
  await advance(firstParityMs - firstFastMs);
  assert.equal(published.length, 2, 'the first parity results');
  fleet.machines = [health('a', 15), health('b')];
  await advance(fastMs);
  assert.equal(published.length, 2, 'a small load change');
  fleet.machines = [health('a', 20), health('b')];
  await advance(fastMs);
  assert.equal(published.length, 3, 'ten points since the last published load');
  fleet.nodes = [node('a', { freshness: 'behind', freshnessReason: 'older' }), node('b')];
  await advance(fastMs);
  assert.equal(published.length, 4);
  assert.deepEqual(severities(published[3]), { a: 'warning', b: 'healthy' });
  await advance(fastMs);
  assert.equal(published.length, 4, 'the same state again');
  assert.ok(monitor.snapshot().revision > published[3].revision);
});

test('the capture check, which takes the capture slot, runs only when asked', async (t) => {
  const { monitor, calls, advance } = setup(t);
  monitor.start();
  await advance(firstParityMs);
  await advance(parityMs);
  assert.equal(calls.parity.length, 2);
  assert.equal(calls.sections.includes('capture'), false);
  await monitor.refresh({ tier: 'parity', machine: 'a' });
  assert.equal(calls.sections.includes('capture'), false);
  await monitor.refresh({ tier: 'parity' });
  assert.equal(calls.sections.includes('capture'), true);
});

test('a busy capture-helper is forgotten after five minutes; a broken one is not', async (t) => {
  const { monitor, fleet, advance } = setup(t);
  const check = { id: 'capture-helper', label: 'capture-helper', detail: '' };
  const shown = () => monitor.snapshot().gateway.checks.map(({ status }) => status);
  monitor.start();
  fleet.checks.set('capture', [{ ...check, ok: true, warn: true }]);
  await monitor.refresh({ tier: 'parity' });
  assert.deepEqual(shown(), ['warn']);
  await monitor.refresh({ tier: 'parity', machine: 'a' });
  assert.deepEqual(shown(), ['warn'], 'one node does not recheck the gateway');
  await advance(parityMs - fastMs);
  assert.deepEqual(shown(), ['warn'], 'scheduled runs keep a recent result');
  await advance(2 * fastMs);
  assert.deepEqual(shown(), []);
  fleet.checks.set('capture', [{ ...check, ok: false }]);
  await monitor.refresh({ tier: 'parity' });
  await advance(2 * parityMs);
  assert.deepEqual(shown(), ['fail']);
});

test('one machine is checked alone, and never replaces the scheduled run of all', async (t) => {
  const waiting: (() => void)[] = [];
  const probes: (string | undefined)[] = [];
  const { monitor, fleet, advance } = setup(t, {
    probeParity: async (machines) => {
      probes.push(machines?.join());
      await new Promise<void>((resolve) => waiting.push(resolve));
      return [];
    },
  });
  fleet.nodes = ['a', 'b', 'c'].map((machine) => node(machine));
  monitor.start();
  const recheck = (machine: string) => monitor.refresh({ tier: 'parity', machine });
  const asked = [recheck('a')];
  await settle();
  asked.push(recheck('b'), recheck('b'), recheck('c'));
  await settle();
  assert.deepEqual(probes, ['a']);
  waiting[0]();
  await settle();
  assert.deepEqual(probes, ['a', 'b,c'], 'the two that waited share one run');
  await advance(firstParityMs);
  waiting[1]();
  await settle();
  await Promise.all(asked);
  assert.deepEqual(probes, ['a', 'b,c', undefined]);
  waiting[2]();
});

test('a node that cannot crop simulators warns with its reason, before and after a parity run', async (t) => {
  const { monitor, fleet } = setup(t);
  const reason = 'accessibility_not_trusted: enable the node binary';
  const stream = { capability: 'capture.stream', status: 'partial' as const, reason };
  fleet.machines = [{ ...health('a'), capabilities: [stream] }, health('b')];
  const fast = await monitor.refresh();
  assert.deepEqual(severities(fast), { a: 'warning', b: 'healthy' });
  assert.deepEqual(fast.nodes[0].captureHelper, { status: 'warn', detail: reason });
  const { nodes } = await monitor.refresh({ tier: 'parity' });
  assert.deepEqual(nodes[0].captureHelper, { status: 'warn', version: '0.4.2', detail: reason });
  assert.deepEqual(nodes[1].captureHelper, { status: 'ok', version: '0.4.2' });
});

test('a probe of an earlier connection says nothing about the restarted node', async (t) => {
  let answer = () => {};
  const { monitor, fleet } = setup(t, {
    probeParity: async () => {
      await new Promise<void>((resolve) => (answer = resolve));
      return [report('a', { captureHelper: null }), report('b')];
    },
  });
  const running = monitor.refresh({ tier: 'parity' });
  await settle();
  fleet.nodes = [node('a', { connectedAt: '2025-12-31T23:00:00.000Z' }), node('b')];
  const rechecked = monitor.refresh({ tier: 'parity', machine: 'a' });
  answer();
  const [a, b] = (await running).nodes;
  assert.equal(a.parityCheckedAt, undefined);
  assert.equal(a.captureHelper.status, 'unknown');
  assert.ok(b.parityCheckedAt);
  await settle();
  answer();
  assert.ok((await rechecked).nodes[0].parityCheckedAt, 'a recheck probes the new daemon');

  const all = monitor.refresh({ tier: 'parity' });
  await settle();
  fleet.nodes = [node('a', { connectedAt: '2025-12-31T23:30:00.000Z' }), node('b')];
  const again = monitor.refresh({ tier: 'parity' });
  answer();
  assert.equal((await all).nodes[0].parityCheckedAt, undefined);
  await settle();
  answer();
  assert.ok((await again).nodes[0].parityCheckedAt, 'so does a recheck of the whole fleet');
});

test('a full recheck that waits for another run keeps the busy capture it found', async (t) => {
  let answer = () => {};
  const { monitor, fleet } = setup(t, {
    probeParity: async () => {
      await new Promise<void>((resolve) => (answer = resolve));
      return [];
    },
  });
  fleet.checks.set('capture', [{ id: 'c', label: 'C', ok: true, warn: true, detail: '' }]);
  const one = monitor.refresh({ tier: 'parity', machine: 'a' });
  await settle();
  const all = monitor.refresh({ tier: 'parity' });
  await settle();
  answer();
  await one;
  await settle();
  answer();
  assert.equal((await all).gateway.checks[0].status, 'warn');
});

test('an explicit refresh always publishes, and one machine probes only that node', async (t) => {
  const { monitor, published, calls } = setup(t);
  await monitor.refresh();
  const before = published.length;
  await monitor.refresh();
  assert.equal(published.length, before + 1);
  assert.equal(calls.parity.length, 0);

  await monitor.refresh({ tier: 'parity' });
  const at = monitor.snapshot().checkedAt.parity;
  assert.ok(at);
  t.mock.timers.tick(5_000);
  const { nodes, checkedAt } = await monitor.refresh({ tier: 'parity', machine: 'b' });
  assert.deepEqual(calls.parity, [undefined, 'b']);
  assert.equal(checkedAt.parity, at, 'one node is not the whole tier');
  assert.equal(nodes[0].parityCheckedAt, at);
  assert.notEqual(nodes[1].parityCheckedAt, at);
  assert.equal(calls.sections.filter((id) => id === 'capture').length, 1);
});

test('a refresh for something unknown is refused before anything runs', async (t) => {
  const { monitor, calls } = setup(t);
  await assert.rejects(monitor.refresh({ tier: 'parity', machine: 'zz' }), {
    code: 'INVALID_PARAMS',
  });
  // JSON from the wire is not checked by the type.
  await assert.rejects(monitor.refresh(JSON.parse('{"tier":"slow"}')), { code: 'INVALID_PARAMS' });
  assert.equal(calls.fleet, 0);
});

test('incidents record disconnects, reconnects, drift and check changes once each', async (t) => {
  const { monitor, fleet, advance } = setup(t);
  monitor.nodeConnected('a');
  await settle();
  assert.deepEqual(kinds(monitor), [], 'a first connection is no incident');

  fleet.nodes = [node('b')];
  monitor.nodeDisconnected('a');
  await settle();
  assert.deepEqual(kinds(monitor), ['node-disconnected:a']);
  fleet.nodes = [node('a', { freshness: 'behind', freshnessReason: 'older' }), node('b')];
  monitor.nodeConnected('a');
  await settle();
  const drifted = ['build-drift:a', 'node-reconnected:a', 'node-disconnected:a'];
  assert.deepEqual(kinds(monitor), drifted);
  await monitor.refresh();
  assert.deepEqual(kinds(monitor), drifted, 'the same drift is reported once');

  const check = { id: 'x', label: 'X', ok: true, detail: '' };
  fleet.checks.set('gateway', [check]);
  await monitor.refresh();
  assert.deepEqual(kinds(monitor), drifted, 'the first status is the baseline');
  fleet.checks.set('gateway', [{ ...check, ok: false }]);
  await monitor.refresh();
  await advance(1);
  assert.equal(monitor.snapshot().incidents[0].summary, 'Gateway: X ok → fail');
  assert.equal(monitor.snapshot().gateway.severity, 'degraded');
  await monitor.refresh();
  assert.equal(kinds(monitor).length, 4);
});

test('a parity check that starts and stops failing is an incident of that node', async (t) => {
  const { monitor, fleet } = setup(t);
  await monitor.refresh({ tier: 'parity' });
  fleet.reports = [report('a'), report('b', { captureHelper: null })];
  await monitor.refresh({ tier: 'parity' });
  fleet.reports = [report('a'), report('b')];
  await monitor.refresh({ tier: 'parity' });
  assert.deepEqual(
    monitor.snapshot().incidents.map(({ summary }) => summary),
    ['b: capture-helper warn → ok', 'b: capture-helper ok → warn'],
  );
});

test('the incident list keeps the newest entries only', async (t) => {
  const { monitor } = setup(t);
  for (let index = 0; index < FLEET_HEALTH_INCIDENT_LIMIT + 5; index += 1)
    monitor.nodeDisconnected(`m${index}`);
  const { incidents } = monitor.snapshot();
  assert.equal(incidents.length, FLEET_HEALTH_INCIDENT_LIMIT);
  assert.equal(incidents[0].machine, `m${FLEET_HEALTH_INCIDENT_LIMIT + 4}`);
  assert.equal(new Set(incidents.map(({ id }) => id)).size, FLEET_HEALTH_INCIDENT_LIMIT);
});

test('a reconnected node is not judged by the load and CLIs of its earlier connection', async (t) => {
  const { monitor, fleet } = setup(t);
  const broken = { ok: false, checkedAt: '', reason: 'gone' };
  fleet.machines = [{ ...health('a'), headroom: 'red', workerCliHealth: broken }, health('b')];
  await monitor.refresh();
  assert.equal(severities(monitor.snapshot()).a, 'degraded');
  fleet.nodes = [node('a', { connectedAt: '2025-12-31T13:00:00.000Z' }), node('b')];
  const [a] = monitor.snapshot().nodes;
  assert.equal(a.load, undefined);
  assert.deepEqual(a.cli, []);
  assert.equal(a.severity, 'healthy');
});

test('nodes: pool machines that never connected are offline and counted', async (t) => {
  const { monitor, fleet } = setup(t);
  fleet.nodes = [node('a')];
  fleet.machines = [health('a')];
  await monitor.refresh();
  const snapshot = monitor.snapshot();
  assert.deepEqual(severities(snapshot), { a: 'healthy', b: 'offline' });
  assert.equal(snapshot.gateway.connectedNodes, 1);
  assert.equal(snapshot.gateway.totalNodes, 2);
});

test('dispose stops every timer and drops results that arrive later', async (t) => {
  let answer = () => {};
  const { monitor, published, calls, advance } = setup(t, {
    version: () => new Promise((resolve) => (answer = () => resolve('2.0.0'))),
  });
  monitor.start();
  await advance(firstFastMs);
  monitor.dispose();
  const ticks = [monitor['fast'], monitor['parity']].map((runs) => t.mock.method(runs, 'tick'));
  answer();
  await settle();
  await advance(parityMs + parityTimeoutMs);
  assert.equal(calls.fleet, 1);
  assert.deepEqual(
    ticks.map(({ mock }) => mock.callCount()),
    [0, 0],
  );
  assert.equal(calls.parity.length, 0);
  assert.equal(published.length, 0);
  assert.equal(monitor.snapshot().gateway.version, 'unknown');
  monitor.nodeDisconnected('a');
  assert.equal(monitor.snapshot().incidents.length, 0);
});

test('nodes that drop while the gateway stops are no incidents', (t) => {
  const { monitor, fleet } = setup(t);
  fleet.stopping = true;
  monitor.nodeDisconnected('a');
  assert.deepEqual(monitor.snapshot().incidents, []);
});
