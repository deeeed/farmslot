// A node daemon stand-in for native-host-reload.live.ts: it owns NativeNodeSessions on a fixture
// state directory like services/node/src/index.ts does, answers routes over loopback HTTP, and
// on SIGTERM runs the same native cleanup as the node's shutdown() before exiting.
import { renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

import type { NodeNativeHostState } from '@farmslot/protocol';

import { NativeNodeSessions } from './native-session.js';

const [root, stateFile] = process.argv.slice(2);
if (!root || !stateFile)
  throw new Error('usage: native-host-reload.live-support.ts <root> <state>');

const sessions = new NativeNodeSessions('fixture-node', 'owner', root, {
  drainPollIntervalMs: 200,
});
await sessions.prepareRuntime();
// As index.ts after registration: the gateway link, here a record of the host-state pushes.
const hostPushes: NodeNativeHostState[] = [];
await sessions.startObservation((message) => {
  if (message.event === 'node.native.host') hostPushes.push(message.payload);
});

const server = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk: Buffer) => (body += chunk.toString()));
  request.on('end', () => {
    const answer = async () =>
      request.url === '/state'
        ? {
            pid: process.pid,
            drainArmed: sessions.drainMonitorArmed,
            host: sessions.hostState(),
            hostPushes,
          }
        : sessions.route({ owner: 'owner', ...(JSON.parse(body) as Record<string, unknown>) });
    answer().then(
      (value) => response.end(JSON.stringify({ ok: true, value })),
      (error: unknown) =>
        response.end(
          JSON.stringify({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          }),
        ),
    );
  });
});

server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no loopback port');
  writeFileSync(`${stateFile}.tmp`, JSON.stringify({ pid: process.pid, port: address.port }));
  renameSync(`${stateFile}.tmp`, stateFile);
});

process.on('SIGTERM', () => {
  // As services/node shutdown(): native cleanup, never a stop of the detached host.
  sessions.dispose();
  server.close();
  process.exit(0);
});
