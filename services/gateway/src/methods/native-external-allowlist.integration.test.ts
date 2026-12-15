import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { NodeFsPathParams, NodeFsReadChunkParams, Principal } from '@farmslot/protocol';

import { fsReadChunk, fsRealpath, fsStat } from '../../../node/src/commands/fs.js';

import { readExternalNativeWorkspaceFile } from './native-workspace-external.js';

test('external preview resolves home-relative roots with the actual execution-node handlers', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'external-node-proof-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = await realpath(root);
  const allowed = path.join(home, 'allowed');
  const alias = path.join(home, 'alias');
  const blocked = path.join(home, 'blocked');
  const outside = path.join(home, 'outside.md');
  await mkdir(path.join(allowed, '.ssh'), { recursive: true });
  await writeFile(path.join(allowed, 'board.md'), 'preview body');
  await writeFile(path.join(allowed, '.ssh', 'config'), 'fixture');
  await writeFile(outside, 'outside');
  await symlink(outside, path.join(allowed, 'escape.md'));
  await symlink(allowed, alias);
  await symlink(path.join(allowed, '.ssh'), blocked);

  const admin: Principal = {
    id: 'preview-admin',
    subject: { type: 'person', displayName: 'Preview admin' },
    roles: [{ role: 'admin', scope: { kind: 'global' } }],
  };
  const read = (file: string) =>
    readExternalNativeWorkspaceFile(admin, { path: file }, true, {
      resolveSession: async () => ({
        session: {
          id: 'preview-session',
          executionNodeId: 'test-node',
          cwd: path.join(home, 'workspace'),
          approvalMode: 'bypass',
        },
        owner: admin.id,
      }),
      listSlotRoots: async () => [],
      resolveHomeDir: async () => home,
      readExternalFileSettings: async () => ({ externalFileAllowlistRoots: ['~/alias', blocked] }),
      remoteRequest: async (machine, method, params) => {
        assert.equal(machine, 'test-node');
        if (method === 'fs.realpath') return fsRealpath(params as NodeFsPathParams);
        if (method === 'fs.stat') return fsStat(params as NodeFsPathParams);
        if (method === 'fs.readChunk') return fsReadChunk(params as NodeFsReadChunkParams);
        throw new Error(`Unexpected filesystem method: ${method}`);
      },
    });

  assert.equal((await read('~/alias/board.md')).content, 'preview body');
  assert.equal((await read(path.join(allowed, 'board.md'))).content, 'preview body');
  await assert.rejects(read('~/allowed/escape.md'), {
    code: 'AUTH_FORBIDDEN',
    message: /Settings.*External file folders/,
  });
  await assert.rejects(read('~/allowed/.ssh/config'), {
    code: 'AUTH_FORBIDDEN',
    message: /sensitive-file protection/,
  });
  await assert.rejects(read('~/blocked/config'), {
    code: 'AUTH_FORBIDDEN',
    message: /sensitive-file protection/,
  });
});
