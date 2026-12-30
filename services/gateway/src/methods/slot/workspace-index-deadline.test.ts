import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { WebSocket, WebSocketServer } from 'ws';

const root = await mkdtemp(path.join(os.tmpdir(), 'workspace-index-deadline-'));
Object.assign(process.env, {
  FARMSLOT_HOME: root,
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
});
await mkdir(path.join(root, 'pool'));
await mkdir(path.join(root, 'projects/proof'), { recursive: true });
await writeFile(path.join(root, 'projects/proof/project.json'), '{"name":"proof"}');
const repo = path.join(root, 'repo');
execFileSync('git', ['init', '-q', '-b', 'main', repo]);
for (const [machine, host] of [
  ['deadline-local', 'localhost'],
  ['deadline-hung', 'remote.invalid'],
  ['deadline-queued', 'remote.invalid'],
])
  await writeFile(
    path.join(root, `pool/${machine}.json`),
    JSON.stringify({
      machine,
      // The fake node answers only the older exec RPC.
      env: { FARMSLOT_NODE_LINK_ENABLED: '0' },
      host,
      ssh_user: 'fixture',
      platform: 'cli',
      project: 'proof',
      slots: [{ id: machine, repo, session: machine }],
    }),
  );
const { registerNode, unregisterByWs } = await import('../../fleet/machine-registry.js');
const { passiveWorkspaceVersions } = await import('./workspace-metadata.js');

test('a connected host that never answers does not hold back the index inspection', async (t) => {
  t.after(() => rm(root, { recursive: true, force: true }));
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const accepted = new Promise<WebSocket>((resolve) => server.once('connection', resolve));
  const node = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const requests: string[] = [];
  node.on('message', (data) => void requests.push(String(data)));
  const socket = await accepted;
  // Registered as able to cancel commands, which the read requires before it sends one.
  const [none, cancellable] = [undefined, true];
  for (const machine of ['deadline-hung', 'deadline-queued'])
    registerNode(machine, 1, socket, none, none, none, none, none, cancellable);
  t.after(async () => {
    unregisterByWs(socket);
    node.terminate();
    socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  });

  const slots = ['deadline-local', 'deadline-hung', 'deadline-queued'].map((slot) => ({ slot }));
  const started = performance.now();
  const versions = await passiveWorkspaceVersions(slots, new Map(), true, 1, 800);
  assert.ok(performance.now() - started < 3_000, 'answered at its deadline');
  assert.deepEqual([...versions.keys()], ['deadline-local'], 'the healthy host is still reported');
  assert.deepEqual(versions.get('deadline-local')?.indexErrors, []);
  // Time enough for a late request to arrive, had one been sent.
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(requests.length, 1, 'the host still waiting its turn is not started');
});
