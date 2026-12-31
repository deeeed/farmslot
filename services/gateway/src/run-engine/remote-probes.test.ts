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
  const { probeRemotePath } = await import('./remote-probes.js');
  // A pool that turns the link off has no other path either.
  for (const [machine, env] of [
    ['offline-node', undefined],
    ['link-off-node', { FARMSLOT_NODE_LINK_ENABLED: '0' }],
  ] as const) {
    await writeFile(
      path.join(root, `${machine}.json`),
      JSON.stringify({
        ...{ machine, env, host: 'node.invalid', ssh_user: 'dev' },
        ...{ project: 'demo', platform: 'cli', os: 'linux' },
        slots: [{ id: `${machine}-slot`, repo: '/slot/repo', session: `${machine}-slot` }],
      }),
    );
    await assert.rejects(probeRemotePath(`${machine}-slot`), {
      code: 'NODE_TRANSPORT_UNAVAILABLE',
      message: new RegExp(`^Node ${machine} is offline: .*deploy-node\\.sh ${machine}`, 'u'),
    });
  }
});
