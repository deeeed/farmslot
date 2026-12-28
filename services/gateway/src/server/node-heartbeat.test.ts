import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { type WebSocket, WebSocketServer } from 'ws';

import {
  SOCKET_HEARTBEAT_INTERVAL_MS,
  socketHeartbeatInterval,
} from '@farmslot/protocol/node/socket-heartbeat';

const INTERVAL_MS = 150;
process.env.FARMSLOT_NODE_HEARTBEAT_MS = String(INTERVAL_MS);
const { watchNodeSocket } = await import('./node-heartbeat.js');

/** A real node-side socket in its own process, so SIGSTOP freezes it as a lost network would. */
async function connectedPeer(t: TestContext, isNode: boolean) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import WebSocket from 'ws'; new WebSocket('ws://127.0.0.1:${port}');`,
    ],
    { cwd: import.meta.dirname, stdio: ['ignore', 'ignore', 'inherit'] },
  );
  t.after(async () => {
    child.kill('SIGKILL');
    for (const client of server.clients) client.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  const [ws, request] = (await once(server, 'connection')) as [WebSocket, IncomingMessage];
  watchNodeSocket(ws, request.socket, () => isNode);
  return { ws, child };
}

test('a node that answers stays connected; once frozen it is dropped within three intervals', async (t) => {
  const { ws, child } = await connectedPeer(t, true);
  await delay(INTERVAL_MS * 6);
  assert.equal(ws.readyState, ws.OPEN, 'pongs alone keep an otherwise idle node connected');

  child.kill('SIGSTOP');
  const frozen = performance.now();
  await once(ws, 'close', { signal: AbortSignal.timeout(4_000) });
  const intervals = (performance.now() - frozen) / INTERVAL_MS;
  assert.ok(intervals > 1 && intervals < 4, `dropped after ${intervals.toFixed(1)} intervals`);
});

test('the default interval detects a dropped connection in under 40 seconds', () => {
  assert.equal(socketHeartbeatInterval({}), SOCKET_HEARTBEAT_INTERVAL_MS);
  assert.ok(SOCKET_HEARTBEAT_INTERVAL_MS * 3 < 40_000);
  for (const value of ['0', '-5', 'soon', '1.5', '90000'])
    assert.throws(() => socketHeartbeatInterval({ FARMSLOT_NODE_HEARTBEAT_MS: value }), /whole/);
});

test('a frozen client that is not a node is left alone', async (t) => {
  const { ws, child } = await connectedPeer(t, false);
  child.kill('SIGSTOP');
  await delay(INTERVAL_MS * 5);
  assert.equal(ws.readyState, ws.OPEN);
});
