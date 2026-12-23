// The gateway's way back for a node's refusal: a real server, one socket for the node and one for
// the person. The node is scripted: a real one refuses this only without a macOS grant.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import WebSocket from 'ws';

import {
  DeviceMethods,
  Methods,
  NODE_DEVICE_METHODS,
  type RequestFrame,
  type ResponseFrame,
} from '@farmslot/protocol';

const root = mkdtempSync(path.join(tmpdir(), 'farmslot-untrusted-'));
const write = (name: string, value: unknown) => {
  const file = path.join(root, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
};
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  FARMSLOT_DISABLE_ORCHESTRATION: '1',
});
const MACHINE = 'untrusted-node';
write('projects/proof/project.json', {
  name: 'proof',
  default_branch: 'main',
  resources: { 'ios-sim': { type: 'device', platform: 'ios', controllable: true } },
});
write(`pool/${MACHINE}.json`, {
  machine: MACHINE,
  host: '127.0.0.1',
  project: 'proof',
  platform: 'ios',
  os: 'macos',
  slots: [
    {
      id: 'proof-1',
      enabled: true,
      mode: 'dispatch',
      repo: path.join(root, 'repo'),
      session: 'proof-1',
      resources: { 'ios-sim': { udid: 'UDID-1' } },
    },
  ],
});
write('status.json', {
  checked_at: new Date().toISOString(),
  slots: [
    {
      slot: 'proof-1',
      machine: MACHINE,
      project: 'proof',
      platform: 'ios',
      lifecycle: 'idle',
      agent: 'idle',
      slot_epoch: 1,
    },
  ],
});

await import('../runtime/mock-pty.test-support.js');
const { createGatewayAuthRuntime, initializeGatewayIdentity } = await import('../security/auth.js');
const { createWebSocketServer, disposeServerResourceObservations } = await import('../server.js');

async function connect(url: string) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
  let next = 0;
  const request = (method: string, params: unknown) =>
    new Promise<ResponseFrame>((resolve) => {
      const id = `untrusted-${++next}`;
      const onMessage = (data: WebSocket.RawData) => {
        const frame = JSON.parse(data.toString()) as ResponseFrame;
        if (frame.type !== 'res' || frame.id !== id) return;
        ws.off('message', onMessage);
        resolve(frame);
      };
      ws.on('message', onMessage);
      ws.send(JSON.stringify({ type: 'req', id, method, params }));
    });
  return { ws, request };
}

test('a device refusal reaches the client with the reason the node gave', async (t) => {
  const auth = createGatewayAuthRuntime({
    FARMSLOT_HOME: path.join(root, 'home'),
    GATEWAY_HOST: '127.0.0.1',
  });
  initializeGatewayIdentity(auth, { host: '127.0.0.1' });
  const server = createServer();
  const wss = createWebSocketServer(server, auth);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    disposeServerResourceObservations();
    rmSync(root, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `ws://127.0.0.1:${address.port}`;

  const details = { untrustedReason: 'accessibility_not_trusted' };
  const node = await connect(url);
  await node.request(Methods.AUTH_CONNECT, { clientKind: 'node' });
  node.ws.on('message', (data) => {
    const frame = JSON.parse(data.toString()) as RequestFrame;
    if (frame.type !== 'req') return;
    const error = { code: 'GEOMETRY_UNTRUSTED', message: 'GEOMETRY_UNTRUSTED: no crop', details };
    const reply = frame.method === NODE_DEVICE_METHODS.tool ? { ok: false, error } : { ok: true };
    node.ws.send(JSON.stringify({ type: 'res', id: frame.id, ...reply }));
  });
  await node.request('node.connect', { machine: MACHINE, pid: 1 });

  const person = await connect(url);
  await person.request(Methods.AUTH_CONNECT, { clientKind: 'ui' });
  // Input takes this same way back, but needs a takeover, which reads the slot's processes first.
  const refused = await person.request(DeviceMethods.uiTool, {
    slotId: 'proof-1',
    resourceId: 'ios-sim',
    action: { tool: 'screenshot' },
  });
  assert.equal(refused.error?.code, 'GEOMETRY_UNTRUSTED');
  assert.equal(refused.error?.message, 'GEOMETRY_UNTRUSTED: no crop');
  assert.deepEqual(refused.error?.details, details);
});
