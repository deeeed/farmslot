import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { nodeDeployArgs } from './node-deploy.js';

test('nodes.deploy forwards a validated instance and private token file by path', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'node-deploy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const token = path.join(dir, 'node.token');
  await writeFile(token, 'secret-token-value\n', { mode: 0o600 });

  assert.deepEqual(await nodeDeployArgs({ machine: 'mini' }), ['mini']);
  const args = await nodeDeployArgs({ machine: 'mini', instance: 'dev', nodeTokenFile: token });
  assert.deepEqual(args, ['mini', '--instance', 'dev', '--node-token-file', token]);
  assert.ok(!args.join(' ').includes('secret-token-value'), 'the token never enters argv');

  const shared = path.join(dir, 'shared.token');
  await writeFile(shared, 'x\n');
  await chmod(shared, 0o644);
  const link = path.join(dir, 'link.token');
  await symlink(token, link);
  for (const [params, message] of [
    [{ machine: '--dry-run' }, /machine must be a node name/],
    [{ machine: 'mini', instance: 'staging' }, /instance must be 'dev' or 'prod'/],
    [{ machine: 'mini', nodeTokenFile: 'node.token' }, /absolute path/],
    [{ machine: 'mini', nodeTokenFile: path.join(dir, 'missing') }, /existing regular file/],
    [{ machine: 'mini', nodeTokenFile: dir }, /existing regular file/],
    [{ machine: 'mini', nodeTokenFile: link }, /existing regular file/],
    [{ machine: 'mini', nodeTokenFile: shared }, /owner only/],
  ] as const)
    await assert.rejects(nodeDeployArgs(params), message, JSON.stringify(params));
});
