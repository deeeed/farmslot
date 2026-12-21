// Fleet health over the real gateway WebSocket server: an operator reads and refreshes it while a
// node connects and disconnects. The gateway's own status and doctor section are stubbed: without
// the running update observer they `git fetch` from origin, which has nothing to do with this wiring.
process.env.NODE_TEST_CONTEXT = '1';

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { mock } from 'node:test';

import WebSocket from 'ws';

import {
  type EventFrame,
  Events,
  type FleetHealthGetResult,
  type FleetHealthSnapshot,
  type FleetHealthUpdatedPayload,
  Methods,
  type RequestFrame,
  type ResponseFrame,
} from '@farmslot/protocol';

await import('../runtime/mock-pty.test-support.js');
const gatewayStatusModule = await import('../methods/gateway-status.js');
mock.module('../methods/gateway-status.js', {
  namedExports: {
    ...gatewayStatusModule,
    gatewayStatus: async () => ({ version: 'canary-version' }),
  },
});
const { monitoredDoctorSections } = await import('../methods/gateway-doctor.js');
const { createGatewayAuthRuntime, initializeGatewayIdentity } = await import('../security/auth.js');
const { broadcastEvent, createWebSocketServer } = await import('../server.js');
const { startFleetHealthMonitor, stopFleetHealthMonitor } = await import('./fleet-health.js');

const MACHINE = 'health-canary-node';

test(
  'health RPCs answer from the monitor and node changes broadcast',
  { timeout: 15_000 },
  async (t) => {
    t.mock.method(monitoredDoctorSections, 'gateway', async () => ({
      id: 'gateway' as const,
      label: 'Gateway',
      checks: [{ id: 'canary', label: 'Canary', ok: true, detail: 'fine' }],
    }));
    const harness = await startServer();
    t.after(() => harness.close());
    const operator = await connect(harness.url);
    await request(operator, Methods.AUTH_CONNECT, { clientKind: 'ui' });
    startFleetHealthMonitor(broadcastEvent);
    t.after(stopFleetHealthMonitor);

    const first = await request(operator, Methods.FLEET_HEALTH_GET, {});
    assert.equal(first.ok, true);
    const { snapshot } = first.payload as FleetHealthGetResult;
    assert.deepEqual(snapshot.checkedAt, { fast: null, parity: null }, 'answered before any check');

    const arrived = nextUpdate(operator, (next) =>
      next.nodes.some(({ machine, connected }) => machine === MACHINE && connected),
    );
    const node = await connect(harness.url);
    await request(node, Methods.AUTH_CONNECT, { clientKind: 'node' });
    assert.equal((await request(node, 'node.connect', { machine: MACHINE, pid: 1 })).ok, true);
    const checked = await arrived;
    assert.ok(checked.checkedAt.fast);
    assert.deepEqual(checked.errors, []);
    assert.equal(checked.gateway.version, 'canary-version');
    assert.deepEqual(
      checked.gateway.checks.map(({ id }) => id),
      ['canary'],
    );

    const published = nextUpdate(operator, () => true);
    const refreshed = await request(operator, Methods.FLEET_HEALTH_REFRESH, { tier: 'fast' });
    assert.equal(refreshed.ok, true, refreshed.error?.message);
    await published;

    const refused = await request(operator, Methods.FLEET_HEALTH_REFRESH, {
      tier: 'parity',
      machine: 'nobody',
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.error?.code, 'INVALID_PARAMS');

    const left = nextUpdate(operator, ({ incidents }) =>
      incidents.some(({ kind, machine }) => kind === 'node-disconnected' && machine === MACHINE),
    );
    node.close();
    const after = (await left).nodes.find(({ machine }) => machine === MACHINE);
    assert.equal(after?.connected ?? false, false);
  },
);

function nextUpdate(
  ws: WebSocket,
  wanted: (snapshot: FleetHealthSnapshot) => boolean,
): Promise<FleetHealthSnapshot> {
  return new Promise((resolve) => {
    const onMessage = (data: WebSocket.RawData) => {
      const frame = JSON.parse(data.toString()) as EventFrame;
      if (frame.type !== 'event' || frame.event !== Events.FLEET_HEALTH_UPDATED) return;
      const { snapshot } = frame.payload as FleetHealthUpdatedPayload;
      if (!wanted(snapshot)) return;
      ws.off('message', onMessage);
      resolve(snapshot);
    };
    ws.on('message', onMessage);
  });
}

async function startServer() {
  const home = mkdtempSync(join(tmpdir(), 'farmslot-fleet-health-'));
  const runtime = createGatewayAuthRuntime({ FARMSLOT_HOME: home, GATEWAY_HOST: '127.0.0.1' });
  initializeGatewayIdentity(runtime, { host: '127.0.0.1' });
  const server = createServer();
  const wss = createWebSocketServer(server, runtime);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test server address');
  return {
    url: `ws://127.0.0.1:${address.port}`,
    close: async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      rmSync(home, { recursive: true, force: true });
    },
  };
}

async function connect(url: string): Promise<WebSocket> {
  const ws = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return ws;
}

let requestId = 0;
function request(ws: WebSocket, method: string, params: unknown): Promise<ResponseFrame> {
  const id = `fleet-health-${++requestId}`;
  return new Promise((resolve, reject) => {
    const onMessage = (data: WebSocket.RawData) => {
      const frame = JSON.parse(data.toString()) as ResponseFrame;
      if (frame.type !== 'res' || frame.id !== id) return;
      ws.off('message', onMessage);
      resolve(frame);
    };
    ws.on('message', onMessage);
    ws.once('error', reject);
    ws.send(JSON.stringify({ type: 'req', id, method, params } satisfies RequestFrame));
  });
}
