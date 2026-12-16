// Node pre-restart drain over the real gateway WebSocket server: an operator client drives
// node.drain, a node client answers with the daemon's real NodeDrain and real child-process exec.
process.env.NODE_TEST_CONTEXT = '1';

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

import WebSocket from 'ws';

import {
  type DrainAction,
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
const {
  admitDisruptiveStep,
  beginMachineDrain,
  cancelGatewayDrain,
  cancelMachineDrain,
  gatewayDrainStatus,
  isMachineDraining,
  machineDrainState,
} = await import('../core/gateway-drain.js');
const { startDrainCancelReconciler } = await import('./drain.js');
const { runDrained, waitForDrain } = await import('../../../../packages/cli/src/commands/drain.js');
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
    // Every child exec is aborted and awaited on any exit, before its FIFO gate is removed.
    const execAbort = new AbortController();
    const runningExecs = new Set<Promise<unknown>>();
    const gateDir = mkdtempSync(join(tmpdir(), 'farmslot-drain-gate-'));
    t.after(async () => {
      execAbort.abort();
      await Promise.allSettled(runningExecs);
      rmSync(gateDir, { recursive: true, force: true });
    });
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
        if (request.method !== 'exec') return send(request.id, true, { ok: true });
        const running = exec({ cmd: params.cmd, timeout: 5_000 }, undefined, execAbort.signal);
        runningExecs.add(running);
        try {
          send(request.id, true, await running);
        } finally {
          runningExecs.delete(running);
        }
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
    // The admitted exec runs until the test opens its gate, so the census below always sees it.
    const gate = join(gateDir, 'gate');
    execFileSync('mkfifo', [gate]);
    const inflightExec = sendNodeRequest(connected, 'exec', {
      cmd: `read -r _ < '${gate}'; echo settled`,
    });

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
    await writeFile(gate, 'go\n');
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

test(
  'a node drain cancelled while the daemon is offline keeps placement held until it acknowledges',
  { timeout: 4000 },
  async (t) => {
    const machine = 'drain-offline-cancel-node';
    const harness = await startServer();
    t.after(() => harness.close());
    t.after(startDrainCancelReconciler());
    const operator = await connect(harness.url);
    await request(operator, Methods.AUTH_CONNECT, { clientKind: 'ui' });
    const drain = async (action: DrainAction) =>
      (await request(operator, Methods.NODE_DRAIN, { machine, action }))
        .payload as NodeDrainStatusResult;
    const node = await connect(harness.url);
    await request(node, Methods.AUTH_CONNECT, { clientKind: 'node' });
    const daemon = new NodeDrain();
    answerAsDaemon(node, daemon);
    assert.equal((await request(node, 'node.connect', { machine, pid: 11 })).ok, true);
    assert.equal((await drain('begin')).drained, true);
    assert.equal(daemon.status().draining, true, 'the daemon refuses executions');

    node.terminate();
    while (getNode(machine)) await drain('status');
    const pending = await drain('cancel');
    assert.equal(pending.draining, true, 'the daemon never heard the cancel');
    assert.equal(pending.cancelPending, true);
    assert.match(pending.daemonUnavailable ?? '', /not connected; the cancel completes when it/);
    assert.equal(isMachineDraining(machine), true, 'placement stays off the machine');
    assert.equal((await drain('status')).cancelPending, true, 'a status read never re-drains');

    // The same daemon process reconnects, still draining: the gateway finishes the cancel.
    const back = await connect(harness.url);
    await request(back, Methods.AUTH_CONNECT, { clientKind: 'node' });
    const cancelled = new Promise<void>((resolve) =>
      answerAsDaemon(back, daemon, (frame) => {
        if ((frame.params as { action?: string }).action === 'cancel') resolve();
      }),
    );
    assert.equal((await request(back, 'node.connect', { machine, pid: 11 })).ok, true);
    assert.equal(isMachineDraining(machine), true, 'held until the daemon acknowledges');
    await cancelled;
    assert.equal(daemon.status().draining, false, 'the daemon admits executions again');
    while (isMachineDraining(machine)) await nextTurn();
    assert.equal((await drain('status')).draining, false);
  },
);

test(
  'a node from before drain support fails the drain closed and its cancel reopens placement',
  { timeout: 4000 },
  async (t) => {
    const machine = 'drain-legacy-node';
    const harness = await startServer();
    t.after(() => harness.close());
    const operator = await connect(harness.url);
    await request(operator, Methods.AUTH_CONNECT, { clientKind: 'ui' });
    const node = await connect(harness.url);
    await request(node, Methods.AUTH_CONNECT, { clientKind: 'node' });
    // An older daemon answers node.drain the way it answers any method it does not know.
    node.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as RequestFrame;
      if (frame.type === 'req')
        node.send(
          JSON.stringify({
            type: 'res',
            id: frame.id,
            ok: false,
            error: { message: `Unknown method: ${frame.method}` },
          }),
        );
    });
    assert.equal((await request(node, 'node.connect', { machine, pid: 21 })).ok, true);
    const begun = await request(operator, Methods.NODE_DRAIN, { machine });
    assert.equal(begun.ok, false);
    assert.match(begun.error?.message ?? '', /Unknown method: node\.drain/);
    const cancelled = (await request(operator, Methods.NODE_DRAIN, { machine, action: 'cancel' }))
      .payload as NodeDrainStatusResult;
    assert.equal(cancelled.draining, false);
    assert.equal(cancelled.cancelPending, undefined);
    assert.equal(isMachineDraining(machine), false, 'the node takes runs again at once');
  },
);

test(
  'a gateway drain another client cancels never reads as drained to the waiting client',
  { timeout: 4000 },
  async (t) => {
    const harness = await startServer();
    t.after(() => harness.close());
    const [waiter, other] = [await connect(harness.url), await connect(harness.url)];
    for (const ws of [waiter, other]) await request(ws, Methods.AUTH_CONNECT, { clientKind: 'ui' });
    const drainOn =
      (ws: WebSocket) =>
      async (action: DrainAction, extra?: { reason?: string; ttlSec?: number; holdId?: string }) =>
        (await request(ws, Methods.GATEWAY_DRAIN, { action, ...extra }))
          .payload as GatewayDrainStatusResult;
    // A dispatch is in flight, so the waiting client's begin does not drain at once.
    const release = await admitDisruptiveStep({
      runId: 'run-dispatch',
      step: 'dispatch',
      stillWanted: () => true,
    });
    assert.ok(release);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const actions: DrainAction[] = [];
    let begun = () => {};
    const beginAnswered = new Promise<void>((resolve) => {
      begun = resolve;
    });
    const waiting = waitForDrain(
      async (action, extra) => {
        actions.push(action);
        const status = await drainOn(waiter)(action, extra);
        if (action === 'begin') begun();
        return status;
      },
      'gateway',
      30,
    );
    await beginAnswered;
    assert.equal((await drainOn(other)('cancel')).draining, false);
    release();
    // The waiting client's next poll finds no hold and nothing in flight.
    t.mock.timers.tick(1_000);
    await assert.rejects(waiting, /gateway drain ended before it drained/);
    assert.deepEqual(actions, ['begin', 'status', 'cancel']);
  },
);

test(
  'a waiter whose drain another operator replaced neither accepts nor cancels the new hold',
  { timeout: 4000 },
  async (t) => {
    const harness = await startServer();
    t.after(() => harness.close());
    t.after(() => cancelGatewayDrain());
    const [waiter, other] = [await connect(harness.url), await connect(harness.url)];
    for (const ws of [waiter, other]) await request(ws, Methods.AUTH_CONNECT, { clientKind: 'ui' });
    const drainOn =
      (ws: WebSocket) =>
      async (action: DrainAction, extra?: { reason?: string; ttlSec?: number; holdId?: string }) =>
        (await request(ws, Methods.GATEWAY_DRAIN, { action, ...extra }))
          .payload as GatewayDrainStatusResult;
    const release = await admitDisruptiveStep({
      runId: 'run-dispatch',
      step: 'dispatch',
      stillWanted: () => true,
    });
    assert.ok(release);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const ownHoldId = 'waiter-hold';
    let begun = () => {};
    const beginAnswered = new Promise<void>((resolve) => {
      begun = resolve;
    });
    const waiting = waitForDrain(
      async (action, extra) => {
        const status = await drainOn(waiter)(action, extra);
        if (action === 'begin') {
          assert.equal(status.holdId, ownHoldId, 'the hold carries the id the waiter chose');
          begun();
        }
        return status;
      },
      'gateway',
      30,
      undefined,
      ownHoldId,
    );
    await beginAnswered;
    // A second operator cancels this drain and opens its own before the dispatch settles.
    await drainOn(other)('cancel');
    const second = await drainOn(other)('begin', { reason: 'second operator' });
    assert.ok(second.holdId && second.holdId !== ownHoldId);
    release();
    t.mock.timers.tick(1_000);
    await assert.rejects(waiting, (error: Error) => {
      assert.match(error.message, /drain was replaced by another drain/);
      assert.match(error.message, /another drain hold is active; left untouched/);
      return true;
    });
    assert.equal(gatewayDrainStatus().holdId, second.holdId, 'the second hold stays');
    // A failed service action bound to the first hold leaves the second one too.
    await assert.rejects(
      runDrained(
        drainOn(waiter),
        undefined,
        () => Promise.reject(new Error('restart failed')),
        ownHoldId,
      ),
      /^Error: restart failed; another drain hold is active; left untouched$/,
    );
    assert.equal(gatewayDrainStatus().holdId, second.holdId);
  },
);

test(
  'an interrupted node drain with its daemon offline reports the cancel as pending',
  { timeout: 4000 },
  async (t) => {
    const machine = 'drain-interrupt-offline-node';
    const harness = await startServer();
    t.after(() => harness.close());
    t.after(() => cancelMachineDrain(machine));
    const operator = await connect(harness.url);
    await request(operator, Methods.AUTH_CONNECT, { clientKind: 'ui' });
    const node = await connect(harness.url);
    await request(node, Methods.AUTH_CONNECT, { clientKind: 'node' });
    answerAsDaemon(node, new NodeDrain());
    assert.equal((await request(node, 'node.connect', { machine, pid: 31 })).ok, true);
    node.terminate();
    const call = async (
      action: DrainAction,
      extra?: { reason?: string; ttlSec?: number; holdId?: string },
    ) =>
      (await request(operator, Methods.NODE_DRAIN, { machine, action, ...extra }))
        .payload as NodeDrainStatusResult;
    while (getNode(machine)) await call('status');
    let begun = () => {};
    const beginAnswered = new Promise<void>((resolve) => {
      begun = resolve;
    });
    const waiting = waitForDrain(
      async (action, extra) => {
        const status = await call(action, extra);
        if (action === 'begin') begun();
        return status;
      },
      `node ${machine}`,
      30,
    );
    await beginAnswered;
    process.emit('SIGINT', 'SIGINT');
    await assert.rejects(waiting, (error: Error) => {
      assert.match(error.message, /interrupted by SIGINT; drain cancel PENDING \(node /);
      assert.match(
        error.message,
        /daemon is not connected; the cancel completes when it reconnects/,
      );
      assert.doesNotMatch(error.message, /admissions reopened/);
      return true;
    });
    assert.equal(isMachineDraining(machine), true, 'placement stays off the machine');
  },
);

// The daemon really drains (its reply says drained) while the gateway hold changes under it.
for (const change of ['expires', 'is replaced'] as const)
  test(
    `a node drain whose hold ${change} during the daemon round trip never reads as drained`,
    { timeout: 4000 },
    async (t) => {
      const machine = `drain-hold-${change.replace(' ', '-')}-in-flight-node`;
      const harness = await startServer();
      t.after(() => harness.close());
      t.after(() => cancelMachineDrain(machine));
      const operator = await connect(harness.url);
      await request(operator, Methods.AUTH_CONNECT, { clientKind: 'ui' });
      const node = await connect(harness.url);
      await request(node, Methods.AUTH_CONNECT, { clientKind: 'node' });
      let release: (() => void) | null = null;
      t.after(() => release?.());
      let replacement: string | undefined;
      answerAsDaemon(node, new NodeDrain(), undefined, async () => {
        if (change === 'is replaced') {
          replacement = beginMachineDrain(machine, { reason: 'another operator' }, 51).holdId;
          return;
        }
        // Expiry, then a prepare admitted on the reopened node.
        cancelMachineDrain(machine, machineDrainState(machine).holdId);
        release = await admitDisruptiveStep({
          runId: 'run-late-prepare',
          step: 'prepare',
          machine,
          stillWanted: () => true,
        });
      });
      assert.equal((await request(node, 'node.connect', { machine, pid: 51 })).ok, true);
      const begun = (await request(operator, Methods.NODE_DRAIN, { machine, holdId: 'mine' }))
        .payload as NodeDrainStatusResult;
      assert.equal(begun.node?.drained, true, 'the daemon itself drained');
      assert.equal(
        begun.drained,
        false,
        'a hold that changed mid round trip never reads as drained',
      );
      assert.equal(begun.draining, false);
      assert.equal(begun.holdId, 'mine', "never the replacement's hold id");
      if (change === 'is replaced') {
        assert.deepEqual(begun.blocking, []);
        assert.equal(machineDrainState(machine).holdId, replacement, 'the replacement stays');
      } else
        assert.deepEqual(
          begun.blocking.map((b) => `${b.runId}:${b.step}`),
          ['run-late-prepare:prepare'],
        );
    },
  );

test(
  'a begin the gateway refuses never cancels the hold another operator holds',
  { timeout: 4000 },
  async (t) => {
    const harness = await startServer();
    t.after(() => harness.close());
    t.after(() => cancelGatewayDrain());
    const [waiter, other] = [await connect(harness.url), await connect(harness.url)];
    for (const ws of [waiter, other]) await request(ws, Methods.AUTH_CONNECT, { clientKind: 'ui' });
    const theirs = (await request(other, Methods.GATEWAY_DRAIN, { reason: 'theirs' }))
      .payload as GatewayDrainStatusResult;
    const call = async (
      action: DrainAction,
      extra?: { reason?: string; ttlSec?: number; holdId?: string },
    ) => {
      const response = await request(waiter, Methods.GATEWAY_DRAIN, { action, ...extra });
      if (!response.ok) throw new Error(response.error?.message);
      return response.payload as GatewayDrainStatusResult;
    };
    // 21600 s plus the CLI's TTL margin is past the gateway's 6 h TTL cap.
    await assert.rejects(waitForDrain(call, 'gateway', 21_600), (error: Error) => {
      assert.match(error.message, /ttlSec must be in/);
      assert.match(error.message, /another drain hold is active; left untouched/);
      return true;
    });
    assert.equal(gatewayDrainStatus().holdId, theirs.holdId, 'the other hold stays');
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
function answerAsDaemon(
  ws: WebSocket,
  daemon: InstanceType<typeof NodeDrain>,
  onDrainAnswered?: (frame: RequestFrame) => void,
  beforeDrainBegin?: () => Promise<void>,
): void {
  ws.on('message', async (raw) => {
    const frame = JSON.parse(raw.toString()) as RequestFrame;
    if (frame.type !== 'req') return;
    const action = (frame.params as { action?: string } | undefined)?.action;
    if (frame.method === 'node.drain' && action !== 'cancel') await beforeDrainBegin?.();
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
    void daemon
      .handle(frame, ws, send, undefined, async (request) => send(request.id, true, {}))
      .then(() => {
        if (frame.method === 'node.drain') onDrainAnswered?.(frame);
      });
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
