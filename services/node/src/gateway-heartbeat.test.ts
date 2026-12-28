import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import WebSocket from 'ws';

const INTERVAL_MS = 150;
process.env.FARMSLOT_NODE_HEARTBEAT_MS = String(INTERVAL_MS);
const { watchGatewaySocket } = await import('./gateway-heartbeat.js');

const GATEWAY = `
  import { WebSocketServer } from 'ws';
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  server.on('listening', () => console.log(server.address().port));
`;

test('a node keeps an idle gateway connection and drops it once the gateway freezes', async (t) => {
  const gateway = spawn(process.execPath, ['--input-type=module', '-e', GATEWAY], {
    cwd: import.meta.dirname,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => gateway.kill('SIGKILL'));
  const [port] = (await once(gateway.stdout, 'data')) as [Buffer];
  const socket = new WebSocket(`ws://127.0.0.1:${String(port).trim()}`);
  t.after(() => socket.terminate());
  watchGatewaySocket(socket);
  await once(socket, 'open');
  await delay(INTERVAL_MS * 6);
  assert.equal(socket.readyState, WebSocket.OPEN);

  gateway.kill('SIGSTOP');
  const frozen = performance.now();
  await once(socket, 'close', { signal: AbortSignal.timeout(4_000) });
  const intervals = (performance.now() - frozen) / INTERVAL_MS;
  assert.ok(intervals > 1 && intervals < 4, `dropped after ${intervals.toFixed(1)} intervals`);
});
