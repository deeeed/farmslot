import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import WebSocket from 'ws';

const INTERVAL_MS = 150;
process.env.FARMSLOT_NODE_HEARTBEAT_MS = String(INTERVAL_MS);
const { watchGatewaySocket } = await import('./gateway-heartbeat.js');

const GATEWAY = `
  import { readFileSync } from 'node:fs';
  import { createServer } from 'node:http';
  import { createServer as createTlsServer } from 'node:https';
  import { WebSocketServer } from 'ws';
  const [key, cert] = process.argv.slice(1).map((file) => readFileSync(file));
  const server = cert ? createTlsServer({ key, cert }) : createServer();
  new WebSocketServer({ server });
  server.listen(0, '127.0.0.1', () => console.log(server.address().port));
`;

/** Freezes a real gateway process and returns how many intervals the node waited to drop it. */
async function intervalsUntilDropped(
  t: TestContext,
  tls?: { key: string; cert: string },
): Promise<number> {
  const gateway = spawn(
    process.execPath,
    ['--input-type=module', '-e', GATEWAY, ...(tls ? [tls.key, tls.cert] : [])],
    { cwd: import.meta.dirname, stdio: ['ignore', 'pipe', 'inherit'] },
  );
  t.after(() => gateway.kill('SIGKILL'));
  const [port] = (await once(gateway.stdout, 'data')) as [Buffer];
  const socket = new WebSocket(
    `${tls ? 'wss' : 'ws'}://127.0.0.1:${String(port).trim()}`,
    tls ? { ca: readFileSync(tls.cert) } : {},
  );
  t.after(() => socket.terminate());
  watchGatewaySocket(socket);
  await once(socket, 'open');
  await delay(INTERVAL_MS * 6);
  assert.equal(socket.readyState, WebSocket.OPEN);

  gateway.kill('SIGSTOP');
  const frozen = performance.now();
  await once(socket, 'close', { signal: AbortSignal.timeout(4_000) });
  return (performance.now() - frozen) / INTERVAL_MS;
}

test('a node keeps an idle gateway connection and drops it once the gateway freezes', async (t) => {
  const intervals = await intervalsUntilDropped(t);
  assert.ok(intervals > 1 && intervals < 4, `dropped after ${intervals.toFixed(1)} intervals`);
});

const opensslAvailable = spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0;

test(
  'a node drops a wss:// gateway that freezes as soon as a ws:// one',
  { skip: opensslAvailable ? false : 'needs openssl' },
  async (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'node-heartbeat-tls-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const tls = { key: path.join(directory, 'key.pem'), cert: path.join(directory, 'cert.pem') };
    const minted = spawnSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
      ].concat(
        ['-keyout', tls.key, '-out', tls.cert, '-days', '1', '-subj', '/CN=127.0.0.1'],
        ['-addext', 'subjectAltName=IP:127.0.0.1'],
      ),
      { encoding: 'utf8' },
    );
    assert.equal(minted.status, 0, minted.stderr);
    const intervals = await intervalsUntilDropped(t, tls);
    assert.ok(intervals > 1 && intervals < 3.5, `dropped after ${intervals.toFixed(1)} intervals`);
  },
);
