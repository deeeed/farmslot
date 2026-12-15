// Node pre-restart drain over the real gateway WebSocket server: an operator client drives
// node.drain, a node client answers with the daemon's real NodeDrain and real child-process exec.
process.env.NODE_TEST_CONTEXT = '1';

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import WebSocket from 'ws';

import {
  type ExecResult,
  type GatewayDrainStatusResult,
  Methods,
  type NodeDrainStatusResult,
  type RequestFrame,
  type ResponseFrame,
} from '@farmslot/protocol';

await import('../runtime/mock-pty.test-support.js');
const { getNode } = await import('../fleet/machine-registry.js');
const { isNodeRequestNotAcceptedError, sendNodeRequest } = await import('../fleet/node-rpc.js');
const { admitDisruptiveStep, isMachineDraining } = await import('../core/gateway-drain.js');
const { createGatewayAuthRuntime, initializeGatewayIdentity } = await import('../security/auth.js');
const { createWebSocketServer } = await import('../server.js');
const { NodeDrain } = await import('../../../node/src/drain.js');
const { exec } = await import('../../../node/src/commands/exec.js');

const MACHINE = 'drain-canary-node';

test(
  'node drain waits for gateway steps and daemon execs, refuses new execs, keeps the rest live',
  {
    timeout: 8000,
  },
  async (t) => {
    const harness = await startServer();
    t.after(() => harness.close());
    const operator = await connect(harness.url);
    await request(operator, Methods.AUTH_CONNECT, { clientKind: 'ui' });
    const daemon = new NodeDrain();
    const passedThrough: string[] = [];
    const node = await connect(harness.url);
    await request(node, Methods.AUTH_CONNECT, { clientKind: 'node' });
    // The node end of the wire: the daemon's drain gate in front of a real exec handler.
    node.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as RequestFrame;
      if (frame.type !== 'req') return;
      const send = (id: string, ok: boolean, payload?: unknown, error?: string, code?: string) =>
        node.send(
          JSON.stringify({
            type: 'res',
            id,
            ok,
            payload,
            error: ok ? undefined : { code, message: error },
          }),
        );
      void daemon.handle(frame, node, send, undefined, async (request) => {
        passedThrough.push(request.method);
        const params = request.params as { cmd: string };
        const result = request.method === 'exec' ? await exec({ cmd: params.cmd }) : { ok: true };
        send(request.id, true, result);
      });
    });
    assert.equal((await request(node, 'node.connect', { machine: MACHINE, pid: 1 })).ok, true);
    const connected = getNode(MACHINE)!;

    // A prepare step on this machine is in flight; a monitoring worker poll keeps running too.
    const release = await admitDisruptiveStep({
      runId: 'run-prepare',
      step: 'prepare',
      machine: MACHINE,
      stillWanted: () => true,
    });
    assert.ok(release);
    const inflightExec = sendNodeRequest(connected, 'exec', { cmd: 'sleep 0.3; echo settled' });

    const begun = (await request(operator, Methods.NODE_DRAIN, { machine: MACHINE }))
      .payload as NodeDrainStatusResult;
    assert.equal(begun.draining, true);
    assert.equal(begun.drained, false);
    assert.deepEqual(
      begun.blocking.map((b) => `${b.runId}:${b.step}`),
      ['run-prepare:prepare'],
    );
    assert.equal(begun.node, null, 'the daemon is not drained while a gateway step may still exec');
    assert.equal(isMachineDraining(MACHINE), true);

    release();
    const forwarded = (
      await request(operator, Methods.NODE_DRAIN, { machine: MACHINE, action: 'status' })
    ).payload as NodeDrainStatusResult;
    assert.equal(forwarded.node?.draining, true);
    assert.equal(forwarded.node?.activeExecs, 1);
    assert.equal(forwarded.drained, false, 'an admitted exec still blocks');

    await assert.rejects(sendNodeRequest(connected, 'exec', { cmd: 'echo refused' }), (error) => {
      assert.ok(isNodeRequestNotAcceptedError(error));
      assert.match((error as Error).message, /is draining; request was not accepted/);
      return true;
    });
    await sendNodeRequest(connected, 'tmux.capture', { session: 'worker' });
    assert.equal(((await inflightExec) as ExecResult).stdout.trim(), 'settled');
    assert.deepEqual(
      passedThrough.filter((method) => method === 'exec' || method === 'tmux.capture'),
      ['exec', 'tmux.capture'],
      'the refused exec never ran; observation requests still pass',
    );

    const drained = (
      await request(operator, Methods.NODE_DRAIN, { machine: MACHINE, action: 'status' })
    ).payload as NodeDrainStatusResult;
    assert.equal(drained.drained, true);

    const cancelled = (
      await request(operator, Methods.NODE_DRAIN, { machine: MACHINE, action: 'cancel' })
    ).payload as NodeDrainStatusResult;
    assert.equal(cancelled.draining, false);
    assert.equal(cancelled.node?.draining, false);
    assert.equal(
      (
        (await sendNodeRequest(connected, 'exec', { cmd: 'echo reopened' })) as ExecResult
      ).stdout.trim(),
      'reopened',
    );

    // A restarted daemon (new pid) starts undrained, so its registration ends the gateway hold.
    await request(operator, Methods.NODE_DRAIN, { machine: MACHINE });
    assert.equal(isMachineDraining(MACHINE), true);
    assert.equal((await request(node, 'node.connect', { machine: MACHINE, pid: 2 })).ok, true);
    assert.equal(isMachineDraining(MACHINE), false);
  },
);

test(
  'a node drain never reports drained while the daemon is disconnected',
  { timeout: 4000 },
  async (t) => {
    const machine = 'drain-offline-node';
    const harness = await startServer();
    t.after(() => harness.close());
    const operator = await connect(harness.url);
    await request(operator, Methods.AUTH_CONNECT, { clientKind: 'ui' });
    const status = async (params: Record<string, unknown> = { action: 'status' }) =>
      (await request(operator, Methods.NODE_DRAIN, { machine, ...params }))
        .payload as NodeDrainStatusResult;
    const node = await connect(harness.url);
    await request(node, Methods.AUTH_CONNECT, { clientKind: 'node' });
    const daemon = new NodeDrain();
    answerAsDaemon(node, daemon);
    assert.equal((await request(node, 'node.connect', { machine, pid: 7 })).ok, true);
    assert.equal((await status({})).drained, true, 'an idle connected daemon drains');

    // The socket drops while the daemon may still run an exec the gateway can no longer count.
    node.terminate();
    // Each status round trip lets the server handle the close; then the registry has dropped it.
    while (getNode(machine)) await status();
    const offline = await status();
    assert.equal(offline.draining, true);
    assert.equal(offline.drained, false);
    assert.equal(offline.node, null);
    assert.match(offline.daemonUnavailable ?? '', /daemon is not connected/);

    // The same daemon process reconnects: its own census decides again.
    const back = await connect(harness.url);
    await request(back, Methods.AUTH_CONNECT, { clientKind: 'node' });
    answerAsDaemon(back, daemon);
    assert.equal((await request(back, 'node.connect', { machine, pid: 7 })).ok, true);
    const online = await status();
    assert.equal(online.drained, true);
    assert.equal(online.daemonUnavailable, undefined);
    await status({ action: 'cancel' });
  },
);

test('gateway.drain begins, reports and cancels over RPC', { timeout: 4000 }, async (t) => {
  const harness = await startServer();
  t.after(() => harness.close());
  const operator = await connect(harness.url);
  await request(operator, Methods.AUTH_CONNECT, { clientKind: 'ui' });
  const call = async (params: unknown) =>
    (await request(operator, Methods.GATEWAY_DRAIN, params)).payload as GatewayDrainStatusResult;
  const begun = await call({ reason: 'rpc canary', ttlSec: 60 });
  assert.equal(begun.draining, true);
  assert.equal(begun.reason, 'rpc canary');
  assert.equal(begun.drained, true);
  assert.equal((await call({ action: 'status' })).draining, true);
  assert.equal((await call({ action: 'cancel' })).draining, false);
  const invalid = await request(operator, Methods.GATEWAY_DRAIN, { ttlSec: -1 });
  assert.equal(invalid.ok, false);
});

/** Answer gateway requests on `ws` through the daemon's real drain gate. */
function answerAsDaemon(ws: WebSocket, daemon: InstanceType<typeof NodeDrain>): void {
  ws.on('message', (raw) => {
    const frame = JSON.parse(raw.toString()) as RequestFrame;
    if (frame.type !== 'req') return;
    const send = (id: string, ok: boolean, payload?: unknown, error?: string, code?: string) =>
      ws.send(
        JSON.stringify({
          type: 'res',
          id,
          ok,
          payload,
          error: ok ? undefined : { code, message: error },
        }),
      );
    void daemon.handle(frame, ws, send, undefined, async (request) => send(request.id, true, {}));
  });
}

async function startServer() {
  const home = mkdtempSync(join(tmpdir(), 'farmslot-drain-rpc-'));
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
async function request(ws: WebSocket, method: string, params: unknown): Promise<ResponseFrame> {
  const id = `drain-test-${++requestId}`;
  const response = new Promise<ResponseFrame>((resolve, reject) => {
    const onMessage = (data: WebSocket.RawData) => {
      const frame = JSON.parse(data.toString()) as ResponseFrame;
      if (frame.type !== 'res' || frame.id !== id) return;
      ws.off('message', onMessage);
      resolve(frame);
    };
    ws.on('message', onMessage);
    ws.once('error', reject);
  });
  ws.send(JSON.stringify({ type: 'req', id, method, params } satisfies RequestFrame));
  return response;
}
