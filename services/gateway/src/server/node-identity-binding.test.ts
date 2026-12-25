process.env.NODE_TEST_CONTEXT = '1';

// ADR-084 slice 1 through the real WebSocket server with issued credentials: a node may only use
// the machine name its credential was issued for, when it registers and on every later frame, and
// a matching pid skips the admission probe only for the credential that registered it. No node here
// declares native sessions, so the native-owner checks do not stand in for the binding.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, type TestContext } from 'node:test';

import WebSocket from 'ws';

import { Methods, type RequestFrame, type ResponseFrame } from '@farmslot/protocol';

// The slots come from real pool files, as every fleet read binds them.
const root = mkdtempSync(join(tmpdir(), 'farmslot-node-binding-'));
const poolDir = join(root, 'pool');
for (const name of ['scripts', 'services/gateway', 'pool', 'projects', 'runs'])
  mkdirSync(join(root, name), { recursive: true });
writeFileSync(join(root, 'CLAUDE.md'), '# Node identity fixture\n');
writeFileSync(join(root, 'scripts/dev.sh'), '#!/bin/sh\n');
writeFileSync(join(root, 'services/gateway/package.json'), '{}');
process.env.FARMSLOT_ROOT = root;
process.env.FARMSLOT_HOME = join(root, 'home');
process.env.FARMSLOT_POOL_DIR = poolDir;
process.env.FARMSLOT_PROJECTS_DIR = join(root, 'projects');
process.env.FARMSLOT_RUNS_DIR = join(root, 'runs');
process.env.FARMSLOT_TEST_STATUS_FILE = join(root, 'fleet-status.json');
writeFileSync(process.env.FARMSLOT_TEST_STATUS_FILE, '{"slots":[]}');
after(() => rmSync(root, { recursive: true, force: true }));

await import('../runtime/mock-pty.test-support.js');
const { getNode } = await import('../fleet/machine-registry.js');
const { getMachineHealth, resetPressureHistoryForTest } = await import('../fleet/node-health.js');
const { nodeExec, sendNodeRequest } = await import('../fleet/node-rpc.js');
const { getCachedResourceStatus } = await import('../fleet/resource-manager.js');
const { loadFleetStatus } = await import('../fleet/state.js');
const { requireWorkerObservation } = await import('../resources/worker-observations.js');
const { createGatewayAuthRuntime, initializeGatewayIdentity } = await import('../security/auth.js');
const { createWebSocketServer } = await import('../server.js');

const SECRET_A = 'a';
const SECRET_B = 'b';

test('a credential cannot register an offline machine it was not issued for', async (t) => {
  const farm = await startFarm(t);
  const intruder = await farm.node(SECRET_A);
  const refused = await connectAs(intruder, farm.b, 1);
  assert.equal(refused.ok, false, 'machine A must not register as machine B');
  assert.equal(refused.error?.code, 'AUTH_FORBIDDEN');
  assert.match(refused.error?.userAction ?? '', new RegExp(`MACHINE_NAME=${farm.a}`, 'u'));
  assert.equal(getNode(farm.b), undefined);

  assert.equal((await connectAs(intruder, farm.a, 1)).ok, true, 'its own machine still registers');
  const owner = await farm.node(SECRET_B);
  assert.equal((await connectAs(owner, farm.b, 2)).ok, true, 'machine B registers itself');
});

test("another machine's credential cannot displace a live node with its pid", async (t) => {
  const farm = await startFarm(t);
  const live = await farm.node(SECRET_B);
  assert.equal((await connectAs(live, farm.b, 4242)).ok, true);
  const registered = getNode(farm.b);

  const intruder = await farm.node(SECRET_A);
  const refused = await connectAs(intruder, farm.b, 4242);
  assert.equal(refused.ok, false, 'a copied pid must not displace the live node');
  assert.equal(refused.error?.code, 'AUTH_FORBIDDEN');
  assert.equal(getNode(farm.b), registered, 'the live node keeps the machine');
  assert.equal(live.readyState, WebSocket.OPEN);
});

test('a second credential for the same machine cannot displace a live node with its pid', async (t) => {
  const farm = await startFarm(t);
  const live = await farm.node(SECRET_B);
  assert.equal((await connectAs(live, farm.b, 4242)).ok, true);
  const registered = getNode(farm.b);

  const other = await farm.node('b2');
  const refused = await connectAs(other, farm.b, 4242);
  assert.equal(refused.ok, false, 'the connected node answers, so it keeps the machine');
  assert.equal(refused.error?.code, 'NODE_ALREADY_CONNECTED');
  assert.equal(getNode(farm.b), registered);
});

test('the same node reconnects at once, and restarts or rotates its credential after a close', async (t) => {
  const farm = await startFarm(t);
  // Never answers a probe: the reconnect below must not wait for one.
  const halfOpen = await farm.node(SECRET_B, 'silent');
  assert.equal((await connectAs(halfOpen, farm.b, 4242)).ok, true);

  const started = Date.now();
  const reconnected = await farm.node(SECRET_B);
  assert.equal((await connectAs(reconnected, farm.b, 4242)).ok, true);
  assert.ok(Date.now() - started < 2_000, 'the same process skips the 3 s admission probe');

  reconnected.close();
  await until(() => getNode(farm.b) === undefined);
  const rotated = await farm.node('b2');
  assert.equal((await connectAs(rotated, farm.b, 4243)).ok, true);
  assert.equal(getNode(farm.b)?.pid, 4243);
});

test("a node cannot report another machine's metrics", async (t) => {
  const farm = await startFarm(t);
  const a = await farm.node(SECRET_A);
  const b = await farm.node(SECRET_B);
  await connectAs(a, farm.a, 1);
  await connectAs(b, farm.b, 2);
  push(b, 'node.metrics', { machine: farm.b, metrics: metrics(11) });
  await handled(b);
  assert.equal(getMachineHealth(farm.b)?.system?.cpuPercent, 11, 'its own report is accepted');

  push(a, 'node.metrics', { machine: farm.b, metrics: metrics(99) });
  await handled(a);
  assert.equal(getMachineHealth(farm.b)?.system?.cpuPercent, 11, "A cannot change B's metrics");
  assert.equal(a.readyState, WebSocket.OPEN, 'the frame is dropped, not the node');

  // The replaced socket stays open, but no longer speaks for its machine.
  const b2 = await farm.node(SECRET_B);
  await connectAs(b2, farm.b, 2);
  push(b, 'node.metrics', { machine: farm.b, metrics: metrics(77) });
  await handled(b);
  assert.notEqual(getMachineHealth(farm.b)?.system?.cpuPercent, 77);
});

test("a node cannot report on another machine's slots", async (t) => {
  const farm = await startFarm(t);
  const a = await farm.node(SECRET_A);
  const b = await farm.node(SECRET_B);
  await connectAs(a, farm.a, 1);
  await connectAs(b, farm.b, 2);
  const report = (machine: string, slotId: string, status: string) => ({
    machine,
    slotId,
    resourceId: 'web',
    status,
  });
  push(b, 'node.resource.changed', report(farm.b, farm.slotB, 'running'));
  await handled(b);
  assert.equal(getCachedResourceStatus(farm.slotB, 'web'), 'running', 'its own slot is accepted');

  push(a, 'node.resource.changed', report(farm.b, farm.slotB, 'stopped'));
  push(a, 'node.resource.changed', report(farm.a, farm.slotB, 'error'));
  await handled(a);
  assert.equal(
    getCachedResourceStatus(farm.slotB, 'web'),
    'running',
    "A can report on B's slot neither as B nor as itself",
  );
  push(a, 'node.resource.changed', report(farm.a, 'slot-in-no-pool', 'running'));
  await handled(a);
  assert.equal(getCachedResourceStatus('slot-in-no-pool', 'web'), 'unknown');
});

test('a node cannot answer a request sent to another machine', async (t) => {
  const farm = await startFarm(t);
  const a = await farm.node(SECRET_A);
  const b = await farm.node(SECRET_B, 'silent');
  await connectAs(a, farm.a, 1);
  await connectAs(b, farm.b, 2);
  let id = '';
  const reply = sendNodeRequest(
    getNode(farm.b)!,
    'health.check',
    {},
    {
      timeout: 2_000,
      onRequestId: (value) => (id = value),
    },
  );
  a.send(JSON.stringify({ type: 'res', id, ok: true, payload: 'forged' }));
  await handled(a);
  // A reconnecting node may answer on its next socket before that socket has registered.
  const b2 = await farm.node(SECRET_B);
  b2.send(JSON.stringify({ type: 'res', id, ok: true, payload: 'genuine' }));
  assert.equal(await reply, 'genuine');
});

test('a replaced socket finishes only the commands it accepted', async (t) => {
  const farm = await startFarm(t);
  const first = await farm.node(SECRET_B, 'silent');
  await connectAs(first, farm.b, 1);
  const send = () => {
    let id = '';
    const reply = sendNodeRequest(
      getNode(farm.b)!,
      'health.check',
      {},
      {
        timeout: 2_000,
        onRequestId: (value) => (id = value),
      },
    );
    return { id, reply };
  };
  const accepted = send();
  const second = await farm.node(SECRET_B, 'silent');
  await connectAs(second, farm.b, 1);
  const later = send();
  const answer = (ws: WebSocket, id: string, payload: string) =>
    ws.send(JSON.stringify({ type: 'res', id, ok: true, payload }));
  answer(first, later.id, 'replaced');
  answer(first, accepted.id, 'closed out');
  await handled(first);
  answer(second, later.id, 'current');
  assert.equal(await accepted.reply, 'closed out');
  assert.equal(await later.reply, 'current');
});

test('a pushed event that names another machine is dropped', async (t) => {
  const farm = await startFarm(t);
  const a = await farm.node(SECRET_A);
  await request(a, 'node.connect', {
    machine: farm.a,
    pid: 1,
    observationCapabilities: { workers: 1 },
  });
  const workers = (machine: string, observedAt: number) =>
    push(a, 'node.tmux.workers.changed', { machine, status: 'ready', observedAt, panes: [] });
  workers(farm.a, 1);
  workers(farm.b, 2);
  await handled(a);
  assert.equal(requireWorkerObservation(farm.a).revision, 1, 'only the first is recorded');
});

test("a node cannot add output to another machine's command", async (t) => {
  const farm = await startFarm(t);
  const a = await farm.node(SECRET_A);
  const b = await farm.node(SECRET_B, 'silent');
  await connectAs(a, farm.a, 1);
  const sent = new Promise<string>((resolve) => {
    b.on('message', (data) => {
      const frame = JSON.parse(data.toString()) as RequestFrame;
      if (frame.type === 'req' && frame.method === 'exec') resolve(frame.id);
    });
  });
  await connectAs(b, farm.b, 2);
  const output: string[] = [];
  const result = nodeExec(farm.b, 'fixture-command', '/', {
    timeout: 5_000,
    onOutput: (_stream, data) => output.push(data),
  });
  const requestId = await sent;
  push(a, 'node.exec.output', { requestId, stream: 'stdout', data: 'forged' });
  push(b, 'node.exec.output', { requestId, machine: farm.a, stream: 'stdout', data: 'mislabeled' });
  await handled(a);
  push(b, 'node.exec.output', { requestId, machine: farm.b, stream: 'stdout', data: 'genuine' });
  b.send(
    JSON.stringify({
      type: 'res',
      id: requestId,
      ok: true,
      payload: { stdout: 'genuine', stderr: '', exitCode: 0 },
    }),
  );
  await result;
  assert.deepEqual(output, ['genuine']);
});

function metrics(cpuPercent: number) {
  return {
    cpuPercent,
    memoryPercent: 1,
    memoryUsedGb: 1,
    memoryTotalGb: 8,
    diskPercent: 1,
    loadAvg1: 0,
    loadAvg5: 0,
    collectedAt: new Date().toISOString(),
  };
}

let farms = 0;
async function startFarm(t: TestContext) {
  const [a, b] = [`bind-a-${++farms}`, `bind-b-${farms}`];
  const slotB = `${b}-1`;
  const home = mkdtempSync(join(root, 'home-'));
  const runtime = createGatewayAuthRuntime({ FARMSLOT_HOME: home, GATEWAY_HOST: '127.0.0.1' });
  initializeGatewayIdentity(runtime, { host: '127.0.0.1' });
  const principal = (machine: string) =>
    runtime.writer.createPrincipal({ type: 'node', displayName: machine, machine }, []).id;
  const [nodeA, nodeB] = [principal(a), principal(b)];
  const secrets: Record<string, string> = {
    a: runtime.writer.issueCredential(nodeA, 'a').secret,
    b: runtime.writer.issueCredential(nodeB, 'b').secret,
    b2: runtime.writer.issueCredential(nodeB, 'b2').secret,
  };
  for (const [machine, id] of [
    [a, `${a}-1`],
    [b, slotB],
  ])
    writeFileSync(
      join(poolDir, `${machine}.json`),
      JSON.stringify({
        machine,
        host: `${machine}.invalid`,
        platform: 'linux',
        slots: [{ id, repo: `/${id}`, project: 'fixture', enabled: false }],
      }),
    );
  await loadFleetStatus(true);
  const server = createServer();
  const wss = createWebSocketServer(server, runtime);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  t.after(async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    // Accepted metrics arm a delayed save that would recreate the removed FARMSLOT_HOME.
    resetPressureHistoryForTest();
  });
  return {
    a,
    b,
    slotB,
    /** An authenticated node client; it answers the gateway's requests unless `silent`. */
    node: async (secret: string, answers: 'answers' | 'silent' = 'answers') => {
      const ws = new WebSocket(`ws://127.0.0.1:${address.port}`);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      if (answers === 'answers')
        ws.on('message', (data) => {
          const frame = JSON.parse(data.toString()) as RequestFrame;
          if (frame.type === 'req')
            ws.send(JSON.stringify({ type: 'res', id: frame.id, ok: true, payload: {} }));
        });
      const auth = await request(ws, Methods.AUTH_CONNECT, {
        clientKind: 'node',
        token: secrets[secret],
      });
      assert.equal(auth.ok, true);
      return ws;
    },
  };
}

function connectAs(ws: WebSocket, machine: string, pid: number): Promise<ResponseFrame> {
  return request(ws, 'node.connect', { machine, pid });
}

function push(ws: WebSocket, event: string, payload: unknown): void {
  ws.send(JSON.stringify({ type: 'event', event, payload }));
}

/** Frames are handled in order, so a round trip means every earlier frame was handled. */
async function handled(ws: WebSocket): Promise<void> {
  await request(ws, 'gateway.ping', {});
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, 'condition not reached');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

let requestId = 0;
function request(ws: WebSocket, method: string, params: unknown): Promise<ResponseFrame> {
  const id = `node-binding-${++requestId}`;
  const response = new Promise<ResponseFrame>((resolve) => {
    const onMessage = (data: WebSocket.RawData) => {
      const frame = JSON.parse(data.toString()) as ResponseFrame;
      if (frame.type !== 'res' || frame.id !== id) return;
      ws.off('message', onMessage);
      resolve(frame);
    };
    ws.on('message', onMessage);
  });
  ws.send(JSON.stringify({ type: 'req', id, method, params } satisfies RequestFrame));
  return response;
}
