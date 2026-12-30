import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const root = await mkdtemp(path.join(os.tmpdir(), 'remote-probes-'));
process.env.NODE_TEST_CONTEXT = '1';
process.env.FARMSLOT_HOME = path.join(root, 'home');
process.env.FARMSLOT_POOL_DIR = root;
process.env.FARMSLOT_TEST_STATUS_FILE = path.join(root, 'status.json');

test('the preflight of a slot on an offline node names the node and how to start it', async (t) => {
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    path.join(root, 'offline-node.json'),
    JSON.stringify({
      ...{ machine: 'offline-node', host: 'node.invalid', ssh_user: 'dev' },
      ...{ project: 'demo', platform: 'cli', os: 'linux' },
      slots: [{ id: 'offline-slot', repo: '/slot/repo', session: 'offline-slot' }],
    }),
  );
  const { probeRemotePath } = await import('./remote-probes.js');
  await assert.rejects(probeRemotePath('offline-slot'), {
    code: 'NODE_TRANSPORT_UNAVAILABLE',
    message: /^Node offline-node is offline: .*deploy-node\.sh offline-node/u,
  });
});
