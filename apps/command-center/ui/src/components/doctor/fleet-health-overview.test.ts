import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { FleetHealthSnapshot, FleetNodeHealth } from '@farmslot/protocol';

import { installFakeGateway } from '../../testing/fake-gateway.js';
import { installFakeViewState } from '../../testing/fake-view-state.js';
import { litBinding, litBindings, litButtonClick, litText } from '../../testing/lit-text.js';

// lit picks its server build only when it loads before `document` exists.
await import('lit');

// A field write tells listeners through this event, which node does not have.
class FakeHashChangeEvent extends Event {}

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const AT = '2026-01-01T00:00:00.000Z';

const node = (machine: string, change: Partial<FleetNodeHealth> = {}): FleetNodeHealth => ({
  machine,
  online: true,
  connected: true,
  draining: false,
  build: { behind: false, freshness: 'current' },
  captureHelper: { status: 'ok', version: '0.4.2' },
  cli: [],
  parity: [],
  severity: 'healthy',
  reasons: [],
  ...change,
});

const snapshot = (change: Partial<FleetHealthSnapshot> = {}): FleetHealthSnapshot => ({
  epoch: 'one',
  revision: 1,
  generatedAt: AT,
  checkedAt: { fast: AT, parity: null },
  errors: [],
  gateway: {
    severity: 'healthy',
    version: '1.2.3',
    protocolVersion: '7',
    uptimeSec: 7_500,
    drain: { draining: false },
    connectedNodes: 1,
    totalNodes: 2,
    checks: [{ id: 'disk', label: 'Gateway disk', status: 'warn', detail: 'low' }],
  },
  nodes: [
    node('mini', {
      severity: 'warning',
      reasons: [{ severity: 'warning', text: 'Older than the gateway' }],
      build: { behind: true, freshness: 'behind', updateCommand: 'deploy mini' },
    }),
    node('studio', { severity: 'offline', online: false, connected: false }),
  ],
  incidents: [
    {
      id: '1',
      at: AT,
      kind: 'node-disconnected',
      severity: 'offline',
      machine: 'studio',
      summary: 'studio disconnected',
    },
  ],
  ...change,
});

test('the Fleet pill and the Doctor overview follow the live snapshot', async (t) => {
  const fake = installFakeGateway(t);
  t.after(installFakeViewState('#doctor'));
  Object.assign(globalThis, { HashChangeEvent: FakeHashChangeEvent });
  t.after(() => Reflect.deleteProperty(globalThis, 'HashChangeEvent'));
  Object.assign(window, { dispatchEvent: () => true });
  const { gateway } = await import('../../gateway-client.js');
  const { fleetHealthFeed } = await import('../../utils/fleet-health.js');
  const { FleetHealthPill } = await import('../fleet-map/fleet-health-pill.js');
  const { FleetHealthOverview } = await import('./fleet-health-overview.js');
  t.after(() => gateway.disconnect());
  gateway.connect();
  await turn();
  const pill = new FleetHealthPill();
  const overview = new FleetHealthOverview();
  t.after(fleetHealthFeed.subscribe(() => {}));
  assert.equal(litText(pill.render()), '', 'nothing before the first answer');

  fake.respond('fleet.health.get', { snapshot: snapshot() });
  await turn();
  assert.match(litText(pill.render()), /Gateway \+ 1\/2 Nodes/);
  assert.equal(litBinding(pill.render(), 'data-severity='), 'degraded');

  const shown = litText(overview.render());
  assert.match(shown, /v1\.2\.3 · protocol 7 · up 2h 5m/);
  assert.match(shown, /Gateway disk/);
  assert.match(shown, /parity checked\s+not yet/);
  assert.match(shown, /studio disconnected/);
  assert.ok(shown.indexOf('<h3>studio') < shown.indexOf('<h3>mini'), 'worst node first');
  assert.doesNotMatch(shown, /deploy mini/, 'cards start closed');

  overview['toggle']('mini');
  assert.equal(location.hash, '#doctor?healthNodes=mini');
  assert.match(litText(overview.render()), /deploy mini/);
  assert.match(litText(overview.render()), /0\.4\.2/);
  overview['toggle']('mini');
  assert.equal(location.hash, '#doctor');

  const filters = litBindings(overview.render(), '@click=').slice(1, 5) as (() => void)[];
  filters[2]();
  assert.equal(location.hash, '#doctor?healthFilter=warnings');
  const filtered = litText(overview.render());
  assert.match(filtered, /<h3>mini/);
  assert.doesNotMatch(filtered, /<h3>studio/);

  const changed = snapshot({ revision: 2, nodes: [node('mini')], incidents: [] });
  fake.sockets.at(-1)!.event('fleet.health.updated', { snapshot: changed });
  assert.equal(litBinding(pill.render(), 'data-severity='), 'healthy');
  assert.match(litText(overview.render()), /No node matches this filter/);
  assert.match(litText(overview.render()), /None since the gateway started/);

  litButtonClick(overview.render(), 'fleet-health-recheck')!();
  const refresh = fake.requests.at(-1)!;
  assert.equal(refresh.method, 'fleet.health.refresh');
  assert.deepEqual(refresh.params, { tier: 'parity' });
  assert.match(litText(overview.render()), /Checking…/);
  fake.sockets.at(-1)!.failure(refresh.id, { code: 'X', message: 'probe broke' });
  await turn();
  assert.match(litText(overview.render()), /probe broke/);
  assert.match(litText(overview.render()), /Recheck now/);

  fake.restart();
  assert.equal(litBinding(pill.render(), 'data-severity='), 'unknown', 'unconfirmed offline');
});

test('the pill opens the Doctor', async (t) => {
  t.after(installFakeViewState('#fleet'));
  const { fleetHealthFeed } = await import('../../utils/fleet-health.js');
  const { FleetHealthPill } = await import('../fleet-map/fleet-health-pill.js');
  t.mock.method(fleetHealthFeed, 'state', () => ({
    snapshot: snapshot(),
    connected: true,
    refreshing: false,
    error: '',
  }));
  const pill = new FleetHealthPill();
  (litBinding(pill.render(), '@click=') as () => void)();
  assert.equal(location.hash, '#doctor');
});
